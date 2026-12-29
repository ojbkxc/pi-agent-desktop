/**
 * 扩展 API 兼容层（compat）。
 */
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition as HostToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";

import {
  COMPAT_EVENTS,
  FORBIDDEN_API,
  FORBIDDEN_EVENTS,
  FORBIDDEN_TOOL_FIELDS,
  type CompatEventName,
} from "./policy";

export { Type } from "typebox";
export type { Static, TSchema } from "typebox";

export {
  COMPAT_EVENTS,
  FORBIDDEN_API,
  FORBIDDEN_EVENTS,
  FORBIDDEN_TOOL_FIELDS,
  ALLOWED_HOST_IMPORT,
  FORBIDDEN_IMPORT_PREFIXES,
  type CompatEventName,
} from "./policy";

export const COMPAT_VERSION = "0.2.0";

export interface CompatTextContent {
  type: "text";
  text: string;
}

export interface CompatImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type CompatContent = CompatTextContent | CompatImageContent;

export interface CompatAutocompleteItem {
  value: string;
  label: string;
  description?: string;
}

export interface CompatSessionStartEvent {
  type: "session_start";
  reason?: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}

export interface CompatAgentStartEvent {
  type: "agent_start";
}

export interface CompatAgentEndEvent {
  type: "agent_end";
  messages: readonly unknown[];
  willContinue?: boolean;
}

export interface CompatSessionShutdownEvent {
  type: "session_shutdown";
  reason?: "quit" | "reload" | "new" | "resume" | "fork";
}

export interface CompatToolCallEvent {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  parentToolCallId?: string;
}

export interface CompatToolResultEvent {
  type: "tool_result";
  toolCallId: string;
  toolName?: string;
  input: Record<string, unknown>;
  content: readonly CompatContent[];
  isError: boolean;
  structuredContent?: unknown;
}

export interface CompatToolCallEventResult {
  block?: boolean;
  reason?: string;
}

export interface CompatToolResultEventResult {
  content?: CompatContent[];
  details?: unknown;
  isError?: boolean;
}

export interface CompatEventMap {
  session_start: CompatSessionStartEvent;
  agent_start: CompatAgentStartEvent;
  agent_end: CompatAgentEndEvent;
  session_shutdown: CompatSessionShutdownEvent;
  tool_call: CompatToolCallEvent;
  tool_result: CompatToolResultEvent;
}

export interface CompatEventResultMap {
  session_start: void;
  agent_start: void;
  agent_end: void;
  session_shutdown: void;
  tool_call: CompatToolCallEventResult;
  tool_result: CompatToolResultEventResult;
}

export interface CompatContext {
  readonly cwd: string;
  readonly mode?: string;
  readonly hasUI?: boolean;
  readonly signal?: AbortSignal;
  /** B1: 当前会话真实 id（由宿主 ExtensionContext.sessionManager.getSessionId() 透出）。 */
  readonly sessionId?: string;
  /** B1: 当前会话真实模型（由宿主 ExtensionContext.model 透出）。 */
  readonly model?: { provider?: string; id?: string };
  isIdle?(): boolean;
  abort?(): void;
  notify?(message: string, type?: "info" | "warning" | "error"): void;
}

export interface CompatToolContext extends CompatContext {
  tools?: readonly unknown[];
  executeTool?(name: string, args: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
}

export interface CompatToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: TParams;
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    ctx: CompatToolContext,
  ): Promise<AgentToolResult<TDetails>>;
}

export interface CompatCommandOptions {
  description?: string;
  getArgumentCompletions?(
    argumentPrefix: string,
  ): CompatAutocompleteItem[] | null | Promise<CompatAutocompleteItem[] | null>;
  handler(args: string, ctx: CompatContext): Promise<void> | void;
}

export type CompatEventHandler<E extends CompatEventName> = (
  event: CompatEventMap[E],
  ctx: CompatContext,
) => CompatEventResultMap[E] | void | Promise<CompatEventResultMap[E] | void>;

export interface CompatApi {
  registerTool<TParams extends TSchema, TDetails = unknown>(tool: CompatToolDefinition<TParams, TDetails>): void;
  registerCommand(name: string, options: CompatCommandOptions): void;
  on<E extends CompatEventName>(event: E, handler: CompatEventHandler<E>): () => void;
  appendEntry<T = unknown>(customType: string, data?: T): void;
  getAllTools(): readonly { name: string }[];
  exec(command: string, args: string[], options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  sendMessage?(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void;
  readonly capabilities: CompatCapabilities;
}

export interface CompatCapabilities {
  registerTool: boolean;
  registerCommand: boolean;
  on: boolean;
  appendEntry: boolean;
  getAllTools: boolean;
  exec: boolean;
  sendMessage: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasFunction(target: unknown, key: string): boolean {
  return isRecord(target) && typeof target[key] === "function";
}

export function describeCapabilities(pi: unknown): CompatCapabilities {
  return {
    registerTool: hasFunction(pi, "registerTool"),
    registerCommand: hasFunction(pi, "registerCommand"),
    on: hasFunction(pi, "on"),
    appendEntry: hasFunction(pi, "appendEntry"),
    getAllTools: hasFunction(pi, "getAllTools"),
    exec: hasFunction(pi, "exec"),
    sendMessage: hasFunction(pi, "sendMessage"),
  };
}

export function assertCapability(pi: unknown, capability: keyof CompatCapabilities): void {
  if (!hasFunction(pi, capability)) {
    throw new Error(`扩展宿主缺少能力 "${capability}"。`);
  }
}

function isAllowedEvent(event: string): event is CompatEventName {
  return (COMPAT_EVENTS as readonly string[]).includes(event);
}

function toCompatEvent(event: CompatEventName, raw: unknown): CompatEventMap[CompatEventName] {
  const source = isRecord(raw) ? raw : {};
  switch (event) {
    case "session_start":
      return {
        type: "session_start",
        reason: source.reason as CompatSessionStartEvent["reason"],
        previousSessionFile: source.previousSessionFile as string | undefined,
      };
    case "agent_start":
      return { type: "agent_start" };
    case "agent_end":
      return {
        type: "agent_end",
        messages: Array.isArray(source.messages) ? source.messages : [],
        willContinue: source.willContinue as boolean | undefined,
      };
    case "session_shutdown":
      return { type: "session_shutdown", reason: source.reason as CompatSessionShutdownEvent["reason"] };
    case "tool_call":
      return {
        type: "tool_call",
        toolCallId: String(source.toolCallId ?? ""),
        toolName: String(source.toolName ?? ""),
        input: isRecord(source.input) ? source.input : {},
        parentToolCallId: source.parentToolCallId as string | undefined,
      };
    case "tool_result":
      return {
        type: "tool_result",
        toolCallId: String(source.toolCallId ?? ""),
        toolName: source.toolName as string | undefined,
        input: isRecord(source.input) ? source.input : {},
        content: Array.isArray(source.content) ? (source.content as CompatContent[]) : [],
        isError: source.isError === true,
        structuredContent: source.structuredContent,
      };
  }
}

function readContextSessionId(source: Record<string, unknown>): string | undefined {
  if (typeof source.sessionId === "string" && source.sessionId) return source.sessionId;
  const sm = source.sessionManager;
  if (isRecord(sm) && typeof sm.getSessionId === "function") {
    try {
      const id = (sm.getSessionId as () => unknown).call(sm);
      if (typeof id === "string" && id) return id;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readContextModel(source: Record<string, unknown>): { provider?: string; id?: string } | undefined {
  const model = source.model;
  if (!isRecord(model)) return undefined;
  const provider = typeof model.provider === "string" ? model.provider : undefined;
  const id = typeof model.id === "string" ? model.id : undefined;
  if (!provider && !id) return undefined;
  return { ...(provider ? { provider } : {}), ...(id ? { id } : {}) };
}

function toCompatContext(ctx: unknown): CompatContext {
  const source = isRecord(ctx) ? ctx : {};
  const ui = source.ui;
  const sessionId = readContextSessionId(source);
  const model = readContextModel(source);
  const compat: CompatContext = {
    cwd: typeof source.cwd === "string" ? source.cwd : "",
    mode: typeof source.mode === "string" ? source.mode : undefined,
    hasUI: typeof source.hasUI === "boolean" ? source.hasUI : undefined,
    signal: source.signal instanceof AbortSignal ? source.signal : undefined,
    ...(sessionId ? { sessionId } : {}),
    ...(model ? { model } : {}),
  };
  if (hasFunction(source, "isIdle")) compat.isIdle = () => (source.isIdle as () => boolean)();
  if (hasFunction(source, "abort")) compat.abort = () => (source.abort as () => void)();
  if (isRecord(ui) && typeof ui.notify === "function") {
    const notify = ui.notify as (message: string, type?: "info" | "warning" | "error") => void;
    compat.notify = (message, type) => notify.call(ui, message, type);
  }
  return compat;
}

function toCompatToolContext(ctx: unknown): CompatToolContext {
  const base = toCompatContext(ctx);
  const source = isRecord(ctx) ? ctx : {};
  const compat: CompatToolContext = { ...base };
  if (Array.isArray(source.tools)) compat.tools = source.tools;
  if (hasFunction(source, "executeTool")) {
    const executeTool = source.executeTool as CompatToolContext["executeTool"] & object;
    compat.executeTool = (name, args, options) => executeTool.call(source, name, args, options);
  }
  return compat;
}

export function assertNoForbiddenToolFields(tool: unknown): void {
  if (!isRecord(tool)) return;
  const hit = FORBIDDEN_TOOL_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(tool, field));
  if (hit.length > 0) {
    throw new Error(
      `工具 "${String(tool.name ?? "?")}" 使用了不允许的工具字段 [${hit.join(", ")}]。`,
    );
  }
}

export function assertApiAllowed(api: string): void {
  if ((FORBIDDEN_API as readonly string[]).includes(api)) {
    throw new Error(`不允许调用宿主 API "${api}"。`);
  }
}

export function assertEventAllowed(event: string): asserts event is CompatEventName {
  if (!isAllowedEvent(event)) {
    const hint = (FORBIDDEN_EVENTS as readonly string[]).includes(event) ? "：该事件两端形状不兼容" : "";
    throw new Error(`不允许订阅事件 "${event}"${hint}。允许的事件：${COMPAT_EVENTS.join(", ")}。`);
  }
}

export function defineCompatTool<TParams extends TSchema, TDetails = unknown>(
  tool: CompatToolDefinition<TParams, TDetails>,
): CompatToolDefinition<TParams, TDetails> {
  assertNoForbiddenToolFields(tool);
  return tool;
}

function toHostToolDefinition<TParams extends TSchema, TDetails>(
  tool: CompatToolDefinition<TParams, TDetails>,
): HostToolDefinition<TParams, TDetails> {
  assertNoForbiddenToolFields(tool);
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters,
    execute: (toolCallId, params, signal, onUpdate, ctx: ExtensionToolContext) =>
      tool.execute(toolCallId, params, signal, onUpdate as AgentToolUpdateCallback<TDetails>, toCompatToolContext(ctx)),
  };
}

export function registerCompatTool<TParams extends TSchema, TDetails = unknown>(
  pi: unknown,
  tool: CompatToolDefinition<TParams, TDetails>,
): void {
  assertCapability(pi, "registerTool");
  (pi as ExtensionAPI).registerTool(toHostToolDefinition(tool));
}

export function registerCompatCommand(pi: unknown, name: string, options: CompatCommandOptions): void {
  assertCapability(pi, "registerCommand");
  if (!name.trim()) throw new Error("命令名不能为空。");
  const rawRegister = (pi as ExtensionAPI).registerCommand as unknown as (
    name: string,
    options: {
      description?: string;
      getArgumentCompletions?: (argumentPrefix: string) => unknown;
      handler: (args: string, ctx: unknown) => unknown;
    },
  ) => void;
  rawRegister(name, {
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.getArgumentCompletions ? { getArgumentCompletions: options.getArgumentCompletions } : {}),
    handler: (args: string, ctx: unknown) => options.handler(args, toCompatContext(ctx)),
  });
}

export function onCompat<E extends CompatEventName>(
  pi: unknown,
  event: E,
  handler: CompatEventHandler<E>,
): () => void {
  assertEventAllowed(event);
  assertCapability(pi, "on");
  const api = pi as ExtensionAPI;
  const rawOn = api.on as unknown as (
    event: string,
    handler: (event: unknown, ctx: unknown) => unknown,
  ) => unknown;
  const off = rawOn(event, (raw: unknown, ctx: unknown) =>
    handler(toCompatEvent(event, raw) as CompatEventMap[E], toCompatContext(ctx)),
  );
  return typeof off === "function" ? (off as () => void) : () => {};
}

export function appendCompatEntry<T = unknown>(pi: unknown, customType: string, data?: T): void {
  assertCapability(pi, "appendEntry");
  (pi as ExtensionAPI).appendEntry(customType, data);
}

export function sendCompatMessage<T = unknown>(
  pi: unknown,
  message: { customType: string; content: string; display: boolean; details?: T },
  options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
): boolean {
  if (!hasFunction(pi, "sendMessage")) return false;
  (pi as ExtensionAPI).sendMessage(message, options);
  return true;
}

export function getCompatTools(pi: unknown): readonly { name: string }[] {
  assertCapability(pi, "getAllTools");
  const tools = (pi as ExtensionAPI).getAllTools();
  return Array.isArray(tools) ? tools : [];
}

export function execCompat(
  pi: unknown,
  command: string,
  args: string[] = [],
  options?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  assertCapability(pi, "exec");
  return (pi as ExtensionAPI)
    .exec(command, args, options as never)
    .then((result) => result as unknown as Record<string, unknown>);
}

export function textContent(text: string): CompatTextContent {
  return { type: "text", text };
}

export function toolTextResult<TDetails = unknown>(text: string, details?: TDetails): AgentToolResult<TDetails> {
  return { content: [textContent(text)], details: details as TDetails };
}

export function toolErrorResult<TDetails = unknown>(text: string, details?: TDetails): AgentToolResult<TDetails> {
  return { content: [textContent(text)], details: details as TDetails, isError: true };
}

export function asCompatApi(pi: unknown): CompatApi {
  if (!isRecord(pi)) {
    throw new Error("扩展宿主对象无效：期望收到 ExtensionAPI 对象。");
  }
  const capabilities = describeCapabilities(pi);
  return {
    capabilities,
    registerTool: (tool) => registerCompatTool(pi, tool),
    registerCommand: (name, options) => registerCompatCommand(pi, name, options),
    on: (event, handler) => onCompat(pi, event, handler),
    appendEntry: (customType, data) => appendCompatEntry(pi, customType, data),
    getAllTools: () => getCompatTools(pi),
    exec: (command, args, options) => execCompat(pi, command, args, options),
    ...(capabilities.sendMessage
      ? {
          sendMessage: (
            message: { customType: string; content: string; display: boolean; details?: unknown },
            options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
          ) => {
            sendCompatMessage(pi, message, options);
          },
        }
      : {}),
  } as CompatApi;
}

export { toCompatContext, toCompatToolContext };
