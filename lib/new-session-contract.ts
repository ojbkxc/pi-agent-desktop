// App-owned initial-session command contract. The runtime adapter alone owns
// SDK construction, model resolution and command/extension execution.
import type { ChatThinkingLevel } from "./chat-settings-shared";
import { isThinkingLevel } from "./project-model-preferences";
import { validateAgentImages } from "./image-attachments";

export interface NewSessionModelRef {
  provider: string;
  modelId: string;
}

export interface NewSessionCommand extends Record<string, unknown> {
  type: string;
}

export interface NewSessionRequest {
  cwd: string;
  initialModel?: NewSessionModelRef;
  thinkingLevel?: ChatThinkingLevel;
  /** Validated against the existing project tool policy only after the adapter
   * determines the server-owned workspace kind. A chat ignores this field.
   */
  requestedToolNames?: unknown;
  command: NewSessionCommand;
}

export type ParsedNewSessionRequest =
  | { ok: true; request: NewSessionRequest }
  | { ok: false; error: string; commandType?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function parseNewSessionRequest(value: unknown): ParsedNewSessionRequest {
  if (!isRecord(value)) return { ok: false, error: "Expected a JSON object" };
  const { cwd, provider, modelId, thinkingLevel, toolNames, ...command } = value;
  const commandType = typeof command.type === "string" ? command.type : undefined;
  const invalid = (error: string): ParsedNewSessionRequest => ({
    ok: false, error, ...(commandType !== undefined ? { commandType } : {}),
  });
  if (!nonemptyString(cwd)) return invalid("cwd is required");
  if (!nonemptyString(commandType)) return invalid("type is required");
  if (provider !== undefined || modelId !== undefined) {
    if (!nonemptyString(provider) || !nonemptyString(modelId)) {
      return invalid("provider and modelId must be provided together as non-empty strings");
    }
  }
  if (thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel)) {
    return invalid("Invalid thinking level");
  }
  // Refuse malformed first prompts/attachments before allocating a runtime.
  // Other command fields remain opaque to preserve the existing extension API.
  if (commandType === "prompt" && typeof command.message !== "string") return invalid("message must be a string");
  if (commandType === "prompt" || commandType === "steer" || commandType === "follow_up" || commandType === "queue_composer") {
    const error = validateAgentImages(command.images);
    if (error) return invalid(error);
  }

  return {
    ok: true,
    request: {
      cwd,
      ...(typeof provider === "string" && typeof modelId === "string" ? { initialModel: { provider, modelId } } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(toolNames !== undefined ? { requestedToolNames: toolNames } : {}),
      command: { ...command, type: commandType },
    },
  };
}

/** The initial state that the existing HTTP response actually needs. */
export interface NewSessionStartState {
  model: NewSessionModelRef | null;
  thinkingLevel?: string | null;
}

/** Keep the existing null (unknown) and omitted distinctions. Never return
 * the SDK's model object, request details, or the rest of get_state here.
 */
export function projectNewSessionStartState(value: unknown): NewSessionStartState {
  if (!isRecord(value)) throw new Error("New session state is unavailable");
  const model = value.model;
  return {
    model: isRecord(model) && nonemptyString(model.provider) && nonemptyString(model.id)
      ? { provider: model.provider, modelId: model.id }
      : null,
    ...(value.thinkingLevel === null || typeof value.thinkingLevel === "string"
      ? { thinkingLevel: value.thinkingLevel } : {}),
  };
}

/** No SessionManager, SDK runtime/auth data, or mutable model leaves the
 * compatibility adapter. Command payload/result remains opaque as before.
 */
export interface NewSessionHandle {
  sessionId: string;
  chatWorkspace: boolean;
  state: NewSessionStartState;
  send(command: NewSessionCommand): Promise<unknown>;
}

export type StartNewSessionOutcome =
  | { ok: true; session: NewSessionHandle }
  | { ok: false; error: string; reason?: "cwd-missing"; cwd?: string };

export interface NewSessionStarter {
  start(request: NewSessionRequest): Promise<StartNewSessionOutcome>;
}
