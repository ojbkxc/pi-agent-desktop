// Pi compatibility adapter for the initial-session port. This is the only
// caller here that sees an actual AgentSession wrapper.
import { stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { allowFileRoot } from "./file-access";
import { invalidateSessionListCache } from "./session-reader";
import { startRpcSession } from "./rpc-manager";
import { ensureChatWorkspace, isChatWorkspacePath } from "./chat-workspace";
import { cwdMissingBody } from "./missing-cwd";
import { validateSessionToolSelection } from "./session-tool-selection";
import { projectNewSessionStartState, type NewSessionStarter } from "./new-session-contract";

export const newSessionStarter: NewSessionStarter = {
  async start(request) {
    const { cwd, initialModel, thinkingLevel, requestedToolNames } = request;
    const chatWorkspace = isChatWorkspacePath(cwd);
    // A chat has no client-selectable tool preset. Ignore stale or crafted
    // requests: its actual server-owned workspace policy decides.
    let toolNames: string[] | undefined;
    if (!chatWorkspace && requestedToolNames !== undefined) {
      try {
        toolNames = validateSessionToolSelection(requestedToolNames);
      } catch {
        return { ok: false, error: "toolNames must contain only built-in tool names (bare or +name modifiers)" };
      }
    }
    if (chatWorkspace) await ensureChatWorkspace();
    let stats;
    try {
      stats = await stat(cwd);
    } catch {
      return { ok: false, ...cwdMissingBody(cwd) };
    }
    if (!stats.isDirectory()) return { ok: false, error: `Not a directory: ${cwd}` };

    // Unique per request: never let two explicit user creates coalesce on the
    // runtime's session-id lock. Resolve the exact model and thinking choice
    // during construction, not with a later mutating SDK command.
    const tempKey = `__new__${randomUUID()}`;
    const { session, realSessionId } = await startRpcSession(tempKey, "", cwd, {
      ...(toolNames !== undefined ? { toolNames } : {}),
      ...(initialModel ? { initialModel } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    });

    // The runtime's actual cwd can differ (a chat root becomes its own folder).
    // Grant only after construction, and retain the existing root-cache update.
    allowFileRoot(session.cwd || cwd);
    invalidateSessionListCache();

    // Answer before session_start finishes if it is waiting for a dialogue:
    // the client needs this id to subscribe to the extension event stream.
    const startupState = projectNewSessionStartState(await session.send({ type: "get_state" }));
    return {
      ok: true,
      session: {
        sessionId: realSessionId,
        chatWorkspace,
        state: startupState,
        send: (command) => session.send(command),
      },
    };
  },
};
