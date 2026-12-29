import type { AgentRunStateFields } from "./agent-run-state";

/**
 * Application-owned browser wire v1. This version names the existing SSE
 * protocol; no schemaVersion is inserted into live frames. SDK-specific event
 * adapters live at the server boundary, not in this contract.
 */
export const AGENT_EVENT_WIRE_VERSION = 1 as const;
export const AGENT_EVENT_HEARTBEAT_MS = 30_000;

/** Open extension/unknown-event envelope. An unknown type is not proof of
 * completion, nor a reason to filter it from the stream. */
export interface AgentEventLike {
  type: string;
  [key: string]: unknown;
}
export interface AgentEventCursorV1 {
  epoch: string;
  seq: number;
}

/** Actual bounded delta projection (no cumulative partial/message/usage at
 * the message_update envelope). Terminal payloads travel unchanged, but are
 * intentionally opaque to the incremental rendering reducer. */
export type ClientAssistantMessageEvent =
  | { type: "start" }
  | { type: "text_start"; contentIndex: number }
  | { type: "text_delta"; contentIndex: number; delta: string }
  | { type: "text_end"; contentIndex: number; content: string }
  | { type: "thinking_start"; contentIndex: number }
  | { type: "thinking_delta"; contentIndex: number; delta: string }
  | { type: "thinking_end"; contentIndex: number; content: string }
  | { type: "toolcall_start"; contentIndex: number; id?: string; toolName?: string }
  | { type: "toolcall_delta"; contentIndex: number; delta: string; id?: string; toolName?: string }
  | { type: "toolcall_end"; contentIndex: number; toolCall: {
      type: "toolCall"; id: string; name: string; arguments: Record<string, unknown>;
    } }
  | { type: "done"; reason: "stop" | "length" | "toolUse" | "deferred"; message: unknown }
  | { type: "error"; reason: "aborted" | "error"; error: unknown };

/** Known message_update projection; unknown subtypes still fit AgentEventLike. */
export interface ClientMessageUpdateEvent extends AgentEventLike {
  type: "message_update";
  assistantMessageEvent: ClientAssistantMessageEvent;
  seq?: number;
}

/** Current server handshake. Cursor fields occur as a pair on wrappers with
 * event logs. Legacy servers can omit running/runState and the cursor. */
export type ConnectedAgentEventV1 = AgentEventLike & {
  type: "connected";
  sessionId: string;
  isStreaming: boolean;
  running?: boolean;
  runState?: AgentRunStateFields;
  resumed?: true;
  pendingExtensionUiIds?: string[];
} & (AgentEventCursorV1 | {epoch?: never;seq?: never});
/** agent_end is a step marker; agent_settled and prompt_done carry actual
 * settlement evidence for different stages. Never manufacture either from the
 * former, an empty log, a disconnected stream, or a heartbeat. */
export type AgentSettlementEventV1 =
  | (AgentEventLike & { type: "agent_end"; seq?: number })
  | (AgentEventLike & { type: "agent_settled" | "prompt_done"; seq?: number; aborted?: boolean; subagentsActive?: boolean });
export type AgentConnectionControlEventV1 =
  | ConnectedAgentEventV1
  | (AgentEventLike & {type:"heartbeat"})
  | (AgentEventLike & {type:"session_ended";sessionId:string})
  | (AgentEventLike & {type:"startup_error";errorMessage?:string});

/** Parse the open event envelope, not its extension payload. Keep previously
 * unknown object events observable; malformed JSON/primitive frames are not
 * events and should not throw in the EventSource callback. */
export function parseAgentEventFrameV1(value: string): AgentEventLike | null {
  try {
    const event: unknown = JSON.parse(value);
    if (!event || typeof event !== "object" || Array.isArray(event)) return null;
    if (typeof (event as { type?: unknown }).type !== "string" || !(event as {type:string}).type) return null;
    return event as AgentEventLike;
  } catch {
    return null;
  }
}

const EPOCH_PATTERN = /^[0-9a-f-]{36}$/i;
const MAX_SEQ_V1 = 999_999_999_999_999;
function validSequence(value: unknown): value is number {
  return typeof value==="number" && Number.isSafeInteger(value) && value>=0 && value<=MAX_SEQ_V1;
}
export function readAgentEventCursorV1(epoch:unknown,seq:unknown): AgentEventCursorV1 | null {
  return typeof epoch==="string" && EPOCH_PATTERN.test(epoch) && validSequence(seq) ? {epoch,seq} : null;
}
/** Exact existing resume parameter shape, shared by the route and client. */
export function parseAgentResumePointV1(value:string|null):AgentEventCursorV1|null {
  if (!value) return null;
  const match = /^([0-9a-f-]{36}):(\d{1,15})$/i.exec(value);
  return match ? readAgentEventCursorV1(match[1],Number(match[2])) : null;
}
export function formatAgentResumePointV1(cursor:AgentEventCursorV1):string {
  return `${cursor.epoch}:${cursor.seq}`;
}

/**
 * A resumed connected frame announces the server's log high-water mark
 * BEFORE the replay is transmitted. It is NOT delivery evidence. Continue
 * from the prior cursor until numbered replay/live events actually arrive.
 * A fallback (non-resumed) handshake still starts from its advertised
 * baseline, preserving the v1 server's full-snapshot behavior.
 */
export function cursorAfterAgentEventV1(previous:AgentEventCursorV1|null,event:AgentEventLike):AgentEventCursorV1|null{
  if(event.type==="connected"){
    const announced=readAgentEventCursorV1(event.epoch,event.seq);
    if(event.resumed!==true)return announced;
    return announced&&previous&&previous.epoch===announced.epoch&&previous.seq<=announced.seq ? previous : null;
  }
  if(event.type==="heartbeat"||!previous||!validSequence(event.seq)||event.seq<=previous.seq)return previous;
  return {epoch:previous.epoch,seq:event.seq};
}
