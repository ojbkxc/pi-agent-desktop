// Compile-time compatibility fixture, deliberately outside production SDK
// inventory. A future SDK event variant must be reviewed here, not silently
// alter the app-owned renderer contract as an inferred type would.
import type { AgentSessionEvent, JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ClientAssistantMessageEvent, ClientMessageUpdateEvent, AgentSettlementEventV1 } from "./agent-event-contract";

type Assert<T extends true> = T;
type JsonDelta = Extract<JsonAgentSessionEvent,{type:"message_update"}>["assistantMessageEvent"];
type RawDelta = Extract<AgentSessionEvent,{type:"message_update"}>["assistantMessageEvent"];
type WithoutPartial<T> = T extends {partial:unknown} ? Omit<T,"partial"> : T;
export type JsonAdapterParity = Assert<JsonDelta extends ClientAssistantMessageEvent ? true : false>;
export type RawAdapterParity = Assert<WithoutPartial<RawDelta> extends ClientAssistantMessageEvent ? true : false>;
export type ExhaustiveKnownNativeKinds = Assert<
  Exclude<ClientAssistantMessageEvent["type"],JsonDelta["type"]> extends never ?
  Exclude<JsonDelta["type"],ClientAssistantMessageEvent["type"]> extends never ? true : false : false
>;
export type SettlementParity = Assert<Extract<AgentSessionEvent,{type:"agent_end"|"agent_settled"}> extends AgentSettlementEventV1 ? true : false>;
export const projectedUpdateWithoutSdkUsage = {
  type:"message_update",assistantMessageEvent:{type:"text_delta",contentIndex:0,delta:"fixture"},
} satisfies ClientMessageUpdateEvent;
