// Application-owned chat -> project continuation port. A prepared copy is
// private until the app has rechecked the source and chosen to publish it.
/** A refusal before publication, or explicitly uncertain publication, must
 * not be described as a retryable generic copy failure. */
export class ChatContinuationConflictError extends Error {
  constructor(message: string) { super(message); this.name = "ChatContinuationConflictError"; }
}

export interface ChatContinuationRequest {
  sessionId: string;
  cwd: string;
}

export type ChatContinuationReply =
  | { status: 200; body: { sessionId: string; path: string; cwd: string; chatFolder: string | null } }
  | { status: 400 | 404 | 409 | 500; body: { error: string } };

export function parseChatContinuationRequest(sessionId: string, body: unknown):
  { ok: true; request: ChatContinuationRequest } | { ok: false; error: string } {
  if (typeof body !== "object" || !body || Array.isArray(body)) return { ok: false, error: "Expected a JSON object" };
  const { cwd } = body as { cwd?: unknown };
  if (typeof cwd !== "string" || !cwd.trim()) return { ok: false, error: "cwd is required" };
  return { ok: true, request: { sessionId, cwd } };
}

export interface ChatContinuationSource {
  sessionId: string;
  path: string;
  cwd: string;
  kind: "chat" | "project";
  chatFolder: string | null;
  /** Opaque observed file version; no session contents cross this boundary. */
  fingerprint: string;
}

export interface PreparedChatContinuation {
  /** Publishes the already sanitized copy atomically; no SDK object returned. */
  publish(): { sessionId: string; path: string };
  discard(): void;
}

export interface ChatContinuationPort {
  resolveTarget(cwd: string): Promise<{ ok: true; cwd: string } | { ok: false; error: string }>;
  readSource(sessionId: string): Promise<ChatContinuationSource | null>;
  isRunning(sessionId: string): boolean;
  sourceUnchanged(source: ChatContinuationSource): boolean;
  prepare(source: ChatContinuationSource, cwd: string): Promise<PreparedChatContinuation>;
  didPublish(result: { sessionId: string; path: string }, cwd: string): void;
}

const refusal = (status: 400 | 404 | 409 | 500, error: string): ChatContinuationReply => ({ status, body: { error } });

export async function continueChatInProject(
  port: ChatContinuationPort, request: ChatContinuationRequest,
): Promise<ChatContinuationReply> {
  try {
    const target = await port.resolveTarget(request.cwd);
    if (!target.ok) return refusal(400, target.error);
    const source = await port.readSource(request.sessionId);
    // A stale cache must never select another session's chat.
    if (!source || source.sessionId !== request.sessionId) return refusal(404, "Session not found");
    if (source.kind !== "chat") return refusal(400, "Only a chat can be continued in a project");
    if (port.isRunning(source.sessionId)) return refusal(409, "Wait for the chat to finish first");
    if (!port.sourceUnchanged(source)) return refusal(409, "The chat changed; try again after it finishes");

    const prepared = await port.prepare(source, target.cwd);
    try {
      // Preparation can take time on large transcripts. An edit/run during it
      // invalidates this copy; do not publish an old or partially copied chat.
      if (port.isRunning(source.sessionId)) return refusal(409, "Wait for the chat to finish first");
      if (!port.sourceUnchanged(source)) return refusal(409, "The chat changed; try again after it finishes");
      const result = prepared.publish();
      port.didPublish(result, target.cwd);
      return { status: 200, body: { ...result, cwd: target.cwd, chatFolder: source.chatFolder } };
    } finally {
      prepared.discard();
    }
  } catch (error) {
    if (error instanceof ChatContinuationConflictError) return refusal(409, error.message);
    // A failed continuation can contain source paths and SDK transcript
    // diagnostics. Do not expose raw parse/file errors to the HTTP client.
    return refusal(500, "This chat could not be continued in a project");
  }
}
