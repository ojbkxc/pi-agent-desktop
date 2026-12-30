/**
 * 宿主桥（TeamHost）—— 团队引擎与既有 subagent runtime 之间的唯一接缝。
 */
import type { CompatToolContext } from "./compat";
import { TEAM_HOST_GLOBAL_KEY, getAgentToolName } from "./constants";

export type MemberRunStatus =
  | "queued"
  | "running"
  | "idle"
  | "parked"
  | "completed"
  | "failed"
  | "aborted"
  | "revived";

export interface MemberSpawnRequest {
  name: string;
  profile: string;
  task: string;
  description: string;
  teamName?: string;
  agentName?: string;
  model?: string;
  thinking?: string;
  isolation?: "worktree";
  runInBackground?: boolean;
}

export interface MemberReviveRequest {
  sessionId: string;
  teamName?: string;
  agentName?: string;
  sessionFile?: string;
  name?: string;
  task?: string;
  description?: string;
}

export interface MemberRunHandle {
  sessionId: string;
  /** Identity of this host execution, not a ticket attempt or acceptance ID. */
  executionId?: string;
  /** Legacy host presentation may project an interrupted run as aborted. */
  settlementUnconfirmed?: true;
  /** Optional scope from the host start/revive request, not inferred from display names. */
  teamName?: string;
  agentName?: string;
  sessionFile?: string;
  status: MemberRunStatus;
  result?: string;
  error?: string;
  description?: string;
  resumed?: boolean;
}

/** Exact, active controller observation only; never terminal/acceptance evidence. */
export interface ActiveMemberExecutionRequest {teamName:string;agentName:string;sessionId:string;executionId:string}
export interface ActiveMemberExecutionObservation extends ActiveMemberExecutionRequest {status:"queued"|"starting"|"running"}
export interface TeamHost {
  readonly kind: "subagent" | "tool" | "none";
  start(request: MemberSpawnRequest, ctx?: CompatToolContext): Promise<MemberRunHandle>;
  revive(request: MemberReviveRequest, ctx?: CompatToolContext): Promise<MemberRunHandle>;
  get(sessionId: string, ctx?: CompatToolContext): Promise<MemberRunHandle | null>;
  /** Optional proof path, memory-only. A missing proof is unknown, not stopped. */
  observeActiveExecution?(expected:ActiveMemberExecutionRequest):ActiveMemberExecutionObservation|null;
  steer(sessionId: string, message: string, ctx?: CompatToolContext): Promise<void>;
  stop(sessionId: string, ctx?: CompatToolContext): Promise<void>;
  wake(request: { sessionId: string; text: string; teamName?:string;agentName?:string }, ctx?: CompatToolContext): Promise<boolean>;
  onFinish(listener: (handle: MemberRunHandle) => void): () => void;
}

export const TERMINAL_RUN_STATUSES: readonly MemberRunStatus[] = ["completed", "failed", "aborted"];

export function isTerminalRunStatus(status: MemberRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

export function createNoopHost(): TeamHost {
  return {
    kind: "none",
    async start() {
      throw new Error(
        "宿主未提供子会话能力（未注入团队宿主桥）。团队数据与邮箱仍可用；请在宿主内置接线中注入 subagent runtime，或设置 PI_TEAM_AGENT_TOOL 指向可调用的生成工具。",
      );
    },
    async revive() {
      throw new Error("宿主未提供子会话能力，无法复活成员。");
    },
    async get() {
      return null;
    },
    async steer() {
      throw new Error("宿主未提供子会话能力，无法向成员发送 steering。");
    },
    async stop() {
      throw new Error("宿主未提供子会话能力，无法停止成员。");
    },
    async wake() {
      return false;
    },
    onFinish() {
      return () => {};
    },
  };
}

export function createToolHost(agentTool: string = getAgentToolName()): TeamHost {
  const listeners = new Set<(handle: MemberRunHandle) => void>();
  const handles = new Map<string, MemberRunHandle>();
  const emit = (handle: MemberRunHandle) => {
    handles.set(handle.sessionId, handle);
    for (const listener of listeners) {
      try {
        listener(handle);
      } catch {
        // 监听器异常不得打断派发
      }
    }
  };
  const readSessionId = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      for (const key of ["sessionId", "session_id", "agent_id", "agentId", "id"]) {
        const found = record[key];
        if (typeof found === "string" && found) return found;
      }
    }
    return undefined;
  };
  const requireExecute = (ctx?: CompatToolContext): NonNullable<CompatToolContext["executeTool"]> => {
    const executeTool = ctx?.executeTool;
    if (!executeTool) {
      throw new Error(`工具桥需要执行 "${agentTool}" 的上下文，但当前调用未提供 executeTool。`);
    }
    return executeTool;
  };
  return {
    kind: "tool",
    async start(request, ctx) {
      const executeTool = requireExecute(ctx);
      const result = await executeTool(agentTool, {
        prompt: request.task,
        subagent_type: request.profile,
        description: request.description,
        run_in_background: request.runInBackground ?? true,
        ...(request.model ? { model: request.model } : {}),
        ...(request.thinking ? { thinking: request.thinking } : {}),
        ...(request.isolation ? { isolation: request.isolation } : {}),
      });
      const sessionId = readSessionId(result);
      if (!sessionId) {
        throw new Error(`工具 "${agentTool}" 未返回可识别的会话 ID，无法登记成员。`);
      }
      const handle: MemberRunHandle = { sessionId, status: "running", description: request.description };
      handles.set(sessionId, handle);
      return handle;
    },
    async revive(request, ctx) {
      const executeTool = requireExecute(ctx);
      const result = await executeTool(agentTool, {
        resume: request.sessionId,
        prompt: request.task ?? "继续你之前的任务，并把结果回报给团队。",
        description: request.description ?? request.name ?? "复活成员",
        run_in_background: true,
      });
      const sessionId = readSessionId(result) ?? request.sessionId;
      const handle: MemberRunHandle = { sessionId, status: "revived", description: request.description };
      emit(handle);
      return handle;
    },
    async get(sessionId) {
      return handles.get(sessionId) ?? null;
    },
    async steer(sessionId, message, ctx) {
      const executeTool = requireExecute(ctx);
      await executeTool("steer_subagent", { agent_id: sessionId, message });
    },
    async stop(sessionId, ctx) {
      const executeTool = requireExecute(ctx);
      await executeTool("get_subagent_result", { agent_id: sessionId, wait: false });
    },
    async wake() {
      return false;
    },
    onFinish(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function getInjectedHost(): TeamHost | undefined {
  const host = (globalThis as Record<string, unknown>)[TEAM_HOST_GLOBAL_KEY];
  if (host && typeof host === "object" && typeof (host as TeamHost).start === "function") {
    return host as TeamHost;
  }
  return undefined;
}

export function setInjectedHost(host: TeamHost | undefined): void {
  if (host === undefined) {
    delete (globalThis as Record<string, unknown>)[TEAM_HOST_GLOBAL_KEY];
    return;
  }
  (globalThis as Record<string, unknown>)[TEAM_HOST_GLOBAL_KEY] = host;
}

export function resolveTeamHost(explicit?: TeamHost): TeamHost {
  if (explicit) return explicit;
  const injected = getInjectedHost();
  if (injected) return injected;
  if (process.env.PI_TEAM_ENABLE_TOOL_BRIDGE === "1") return createToolHost();
  return createNoopHost();
}
