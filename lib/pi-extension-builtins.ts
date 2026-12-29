/**
 * pi-agent-desktop 内置接线：把跨端扩展（lsp-mcp / pi-team / pi-purge / goal / memory /
 * tool-approval）的工厂包成 `builtin:` 扩展，交给普通会话的 extensionFactories。
 *
 * 形态与 lib/builtin-extensions.ts 的 `builtin(name, factory)` 一致：`builtin: true`
 * 让 SDK 把它当 `builtin:<name>` 资源——默认加载，`-builtin:<name>` 或 `--no-extensions`
 * 可关闭。`replaceable: true` 允许用户用同名工具/命令的第三方扩展顶替。
 *
 * 接线到两处（都在 lib/rpc-manager.ts 与 lib/subagent-runtime.ts）：
 *   - **普通会话**：九个扩展全给（normal-session 分支）。
 *   - **团队成员（子会话）**：只给 pi-lsp 与 pi-team，且 pi-team **不带 controller** ——
 *     成员因此只有邮箱，派发在宿主层结构性抛错（见 lib/builtin-extensions.ts 的
 *     `createSubagentBuiltinExtensions`）。成员也**不给** pi-memory（注入会污染成员提示词，
 *     且成员没有设置页去管理条目）、pi-tool-approval 与 pi-desktop-control（成员没有可点
 *     确认的 UI，桌面控制对无 UI 必须 fail-closed）。无人值守普通会话（`skipToolApproval`）
 *     同样不挂 pi-tool-approval 与 pi-desktop-control。chat-only 与 workspace chat 仍然
 *     一个都不给：团队工具会派发子会话，属于 agent 委派能力，不应出现在聊天策略下；LSP 也
 *     只在真正的项目会话里才有意义；pi-purge 的 `/purge` 命令在聊天策略下没有意义。
 */
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createPiTeamExtension, type SessionInfoSnapshot } from "./team-engine";
import lspExtension from "lsp-mcp";
import { createSubagentTeamHost, createUnavailableTeamHost } from "./pi-team-host";
import { createGoalExtension } from "./goal/goal-extension";
import { createMemoryExtension } from "./memory/extension";
import { createMemoryStore } from "./memory/store";
import { createToolApprovalExtension } from "./tool-approval/extension";
import { createBackgroundJobsExtension } from "./background-jobs/extension";
import { createPinnedSessionsExtension } from "./pinned-sessions/extension";
import { createDesktopControlExtension } from "./desktop-control/extension";
import { PI_EXTENSION_BUILTIN_NAMES } from "./pi-extension-names";
import { isBuiltInSubagentsEnabled } from "./subagent-settings";
import type { SubagentController } from "./subagent-runtime";
import { sanitizeTeamName, teamDirFor, writeDesktopLeadSession } from "./agent-teams-swimlane-store";
import { getTeamPlanApprovalMode } from "./agent-teams-settings";

// pi-purge 的加载方式与另两个不同，这里必须用运行时加载而不是顶层 import：
// 它不编译、不发 dist，入口是纯 TS 源码 `extensions/pi-purge.ts`，且 package.json
// 没有 main / exports —— 只能按子路径导入那个 .ts 文件本身。
// 顶层 `import "pi-purge/extensions/pi-purge.ts"` 会被 webpack 静态解析，
// 而它的 loader 链把该文件当 JS 解析（`import type` 是 TS 语法）→ build 直接失败；
// `serverExternalPackages` 只按**包名**匹配，覆盖不到这个子路径。
// 所以走 `webpackIgnore` 的动态 import：打包期完全不碰，运行时由 Node ≥22.19 的
// 原生 type stripping 直接执行 .ts。desktop 的 engines 要求 >=22.19.0，成立。
const PI_PURGE_ENTRY = "pi-purge/extensions/pi-purge.ts";

async function loadPiPurgeExtension(): Promise<(pi: ExtensionAPI) => void> {
  const mod = (await import(/* webpackIgnore: true */ PI_PURGE_ENTRY)) as {
    default?: (pi: ExtensionAPI) => void;
  };
  if (typeof mod.default !== "function") {
    throw new Error(`${PI_PURGE_ENTRY} 没有默认导出的注册钩子`);
  }
  return mod.default;
}

const [
  LSP_BUILTIN_NAME,
  TEAM_BUILTIN_NAME,
  PURGE_BUILTIN_NAME,
  GOAL_BUILTIN_NAME,
  MEMORY_BUILTIN_NAME,
  TOOL_APPROVAL_BUILTIN_NAME,
  BACKGROUND_JOBS_BUILTIN_NAME,
  PINNED_SESSIONS_BUILTIN_NAME,
  DESKTOP_CONTROL_BUILTIN_NAME,
] = PI_EXTENSION_BUILTIN_NAMES;

function builtin(name: string, factory: (pi: ExtensionAPI) => void | Promise<void>): InlineExtension {
  return { name, factory, replaceable: true, builtin: true };
}

const TEAM_CREATE_TOOL_NAME = "team_create";

/** 命名提示的 system prompt 截面名。 */
export const TEAM_NAMING_SECTION = "team-naming";

/** 计划审批提示的 system prompt 截面名。 */
export const TEAM_PLAN_APPROVAL_SECTION = "team-plan-approval";

// 只对 lead 注入的命名提示。语言中立（英文），因为服务端拿不到 locale —— i18n 只在浏览器
// localStorage，见 docs/i18n.md：i18n 不与服务端耦合，故这里不按语言分叉。
export const TEAM_NAMING_GUIDE = `When you call team_create, team_name must be a path-safe identifier: ASCII letters, digits and hyphens only. It becomes the team's directory name. Put the human-readable name — including a Chinese name — in the description field; that is what the team list shows.

Two names that sanitize to the same identifier collide: every non-ASCII character (e.g. any Chinese character) collapses to a hyphen, so two all-Chinese names both become "-". The second team_create then fails because that directory already exists. Give each team a distinct ASCII team_name.`;

/**
 * 计划审批提示：桌面端**强制**先把计划交给用户确认，再派发成员（用户 2026-11-12 拍板
 * 「默认走审批」）。仅提示不够——模型只要仍给 team_create 传 spawn=true 就会绕过审批，
 * 所以 tool_call 钩子同时把 spawn 改写成 false（见 teamBuiltin）。这段提示解释改写后的
 * 预期动作序列，否则模型会以为派发失败而反复重试。
 */
export const TEAM_PLAN_APPROVAL_GUIDE = `This desktop always reviews a team plan before any member runs. Two rules follow from that:

1. Call team_create with spawn=false (the host forces this even if you pass true), then immediately call team_plan { operation: "submit" } with the full member list (id / name / agent_type / prompt / provider_id / model_id) and the task graph (every task has exactly one owner_id, every member owns at least one task, dependencies acyclic). The plan card appears in the user's chat; the user can edit models, agent presets and task owners there.
2. Do not launch on your own. Wait for the user. When the user approves, you receive a prompt telling you the exact request_id to pass to team_plan { operation: "approve" }, followed by team_plan { operation: "launch" } to spawn the members. Approving does not start them.

If team_create returns "未派发成员（spawn=false）", that is the expected outcome — proceed to submit the plan, do not retry team_create. Never work around this by calling team_plan launch before the user has approved.

Give every member an explicit provider_id / model_id in the plan: the trustworthy one for planning and review, a cheaper one for search and bulk edits. Do not leave them to the lead's own model — the desktop records the leader runtime as unknown, and a member left on "unknown" cannot be spawned.`;

export const TEAM_AUTO_LAUNCH_GUIDE = `This desktop is configured for automatic team launch (planApprovalMode = "auto").

1. You may pass spawn=true to team_create or submit a plan and proceed directly with team_plan { operation: "approve" } and team_plan { operation: "launch" } without waiting for manual approval.
2. Still give every member an explicit provider_id / model_id and use isolation: "worktree" for members that edit code concurrently in the same repository.
3. For team_create, use an ASCII slug for team_name and put the human-readable name in description.`;

/**
 * team_create 撞目录时的拦截文案。
 *
 * 目录 slug 是把 team_name 里所有非字母数字字符压成 `-` 得出的，因此「前端队」「后端队」
 * 这类中文名的 slug 都是同一串短横线。pi-team 只会回一句「团队 "后端队" 已存在」，用的还是
 * 请求原名 —— 用户会以为「后端队」被占了，完全看不懂。这里说清是**目录名**撞了、跟谁撞。
 */
export function teamCreateCollisionReason(slug: string, existingDisplayName: string): string {
  return `目录名 "${slug}" 已被团队「${existingDisplayName}」占用（中文/符号名会被压成同一串短横线）。`
    + `请给 team_name 一个路径安全的 ASCII 标识符（字母、数字、短横线），人类可读名（含中文名）写进 description。`;
}

/** 读既有团队的 displayName（config.json 的原始 name）；读不到回落 null。 */
function readTeamDisplayName(teamDir: string): string | null {
  try {
    const config = JSON.parse(readFileSync(join(teamDir, "config.json"), "utf8")) as { name?: unknown };
    return typeof config.name === "string" && config.name.trim() ? config.name : null;
  } catch {
    return null;
  }
}

/** LSP 扩展：注册单个 `lsp` 工具，并把 write/edit 后的诊断织入工具结果。 */
function lspBuiltin(): InlineExtension {
  return builtin(LSP_BUILTIN_NAME, (pi) => {
    // 两端的 ExtensionAPI 来自各自 @earendil-works/pi-coding-agent；结构一致，
    // 但跨包类型可能因 minor 版本差异不精确对齐，这里按扩展入口的实参类型收窄。
    lspExtension(pi as unknown as Parameters<typeof lspExtension>[0]);
  });
}

/**
 * 团队扩展：注册 team_* 工具；宿主桥在 session_start 时绑定「哪个会话在跑团队工具」，
 * 从而把 createSubagentController 的 start/resume/steer 复用成团队成员的 spawn/revive/steer。
 *
 * 成员身份（`identity`）不再走进程 env 跨 await 的注入窗口（并发派发会串号，见
 * lib/subagent-runtime.ts 的旧窗口），而是作为参数流进本闭包，在工厂同步函数体内
 * 设置/还原 env：团队引擎的 createTeamRuntime 在构造期同步捕获
 * `process.env.PI_AGENT_NAME / PI_TEAM_NAME`，set → 捕获 → restore 之间没有任何
 * await，对其他并发派发是原子的。
 */
function teamBuiltin(
  controller: SubagentController | undefined,
  identity?: { agentName?: string; teamName?: string },
): InlineExtension {
  return builtin(TEAM_BUILTIN_NAME, (pi) => {
    let sessionContext: ExtensionContext | undefined;
    const host =
      controller && isBuiltInSubagentsEnabled()
        ? createSubagentTeamHost(controller, { getContext: () => sessionContext })
        : createUnavailableTeamHost();
    const getSessionInfo = (): SessionInfoSnapshot | undefined => {
      const ctx = sessionContext;
      if (!ctx) return undefined;
      const sessionId = ctx.sessionManager?.getSessionId?.();
      const model = ctx.model as { provider?: string; id?: string } | undefined;
      return {
        ...(sessionId ? { sessionId } : {}),
        ...(model?.provider ? { providerId: model.provider } : {}),
        ...(model?.id ? { modelId: model.id } : {}),
        ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
      };
    };
    pi.on("session_start", (_event, ctx) => {
      sessionContext = ctx;
    });
    // team_create 撞目录预检 + 可配置的计划审批模式：
    // 仅在 planApprovalMode === "review"（默认）时强制把 spawn 改写成 false。
    pi.on("tool_call", (event) => {
      if (event.toolName !== TEAM_CREATE_TOOL_NAME) return undefined;
      const input = event.input as { team_name?: unknown; spawn?: unknown } | undefined;
      if (!identity?.agentName && input && input.spawn !== false && getTeamPlanApprovalMode() === "review") {
        // 目标字段不存在时也要建出来：teamTools 用 `params.spawn !== false` 判派发。
        input.spawn = false;
      }
      // 与 teamTools 逐字一致：它用未 trim 的 params.team_name 落目录（sanitizeName 会把空格
      // 也压成 '-'），所以这里也不 trim，只拿 trim 结果判空。
      const rawName = typeof input?.team_name === "string" ? input.team_name : "";
      if (!rawName.trim()) return undefined;
      const dir = teamDirFor(rawName);
      if (!existsSync(dir)) return undefined;
      const slug = sanitizeTeamName(rawName);
      const display = readTeamDisplayName(dir) ?? slug;
      return { block: true, reason: teamCreateCollisionReason(slug, display) };
    });
    // 提示只给 lead：成员（identity.agentName 存在）不建团队。
    if (!identity?.agentName) {
      pi.on("before_agent_start", (event) => {
        event.systemPromptOptions.sections[TEAM_NAMING_SECTION] = TEAM_NAMING_GUIDE;
        event.systemPromptOptions.sections[TEAM_PLAN_APPROVAL_SECTION] =
          getTeamPlanApprovalMode() === "auto" ? TEAM_AUTO_LAUNCH_GUIDE : TEAM_PLAN_APPROVAL_GUIDE;
        return undefined;
      });
      // team_create 成功后记下「这个团队的 lead 是当前会话」。
      // 失败结果不记，避免把别人的或失败的团队归到当前会话。
      pi.on("tool_result", async (event, ctx) => {
        if (event.toolName !== TEAM_CREATE_TOOL_NAME) return undefined;
        if (event.isError) return undefined;
        const input = event.input as { team_name?: unknown } | undefined;
        const rawName = typeof input?.team_name === "string" ? input.team_name.trim() : "";
        if (!rawName) return undefined;
        try {
          await writeDesktopLeadSession(rawName, ctx.sessionManager.getSessionId());
        } catch {
          // 记录失败不影响团队本身；成员派发后仍可反推（只是晚一轮）。
        }
        return undefined;
      });
    }
    const previousAgentName = process.env.PI_AGENT_NAME;
    const previousTeamName = process.env.PI_TEAM_NAME;
    const captureIdentity = Boolean(identity?.agentName || identity?.teamName);
    if (captureIdentity) {
      if (identity?.agentName) process.env.PI_AGENT_NAME = identity.agentName;
      if (identity?.teamName) process.env.PI_TEAM_NAME = identity.teamName;
    }
    try {
      createPiTeamExtension(pi as unknown as Parameters<typeof createPiTeamExtension>[0], host, { getSessionInfo });
    } finally {
      if (captureIdentity) {
        if (identity?.agentName) {
          if (previousAgentName === undefined) delete process.env.PI_AGENT_NAME;
          else process.env.PI_AGENT_NAME = previousAgentName;
        }
        if (identity?.teamName) {
          if (previousTeamName === undefined) delete process.env.PI_TEAM_NAME;
          else process.env.PI_TEAM_NAME = previousTeamName;
        }
      }
    }
  });
}

/**
 * prompt 切换扩展：注册 `/purge` 命令，在 pi 内置人设与自定义 prompt 文件之间切换。
 * pi-purge 的默认导出是 `(pi: ExtensionAPI) => void` 的注册钩子（非工厂），
 * 与 builtin() 的 factory 签名直接兼容。加载方式见文件顶部 PI_PURGE_ENTRY 的说明。
 */
function purgeBuiltin(): InlineExtension {
  return builtin(PURGE_BUILTIN_NAME, async (pi) => {
    const register = await loadPiPurgeExtension();
    register(pi);
  });
}

/**
 * 目标模式扩展：注册 `/goal` 命令与 `goal_complete` 工具，每轮结束按双闸（默认 20 轮 /
 * 10 分钟）自动续跑，触顶转 paused。**只给普通项目会话**——chat-only 与团队成员子会话都
 * 不经这里（见文件顶部与 lib/builtin-extensions.ts 的分发口径）。
 */
function goalBuiltin(): InlineExtension {
  return builtin(GOAL_BUILTIN_NAME, createGoalExtension());
}

/**
 * 长期记忆扩展：注册 `memory` 工具，并在 `context_with_system` 里把记忆清单注入首条
 * system 消息。store 用默认构造（`<agent dir>/pi-web/memory.json`），与 `/api/memory`
 * 读写同一文件。**只给普通会话**：成员会话没有设置页管理条目，注入还会污染成员提示词。
 */
function memoryBuiltin(): InlineExtension {
  const memory = createMemoryExtension({ store: createMemoryStore() });
  if (typeof memory === "function") return builtin(MEMORY_BUILTIN_NAME, memory);
  // 记忆扩展自带 `hidden: true`（不占启动扩展列表）；只换成 builtin 资源名，
  // 否则 `-builtin:pi-memory` 匹配不到它。
  return { ...memory, name: MEMORY_BUILTIN_NAME, builtin: true, replaceable: true };
}

/**
 * 命令审批扩展：`tool_call` 钩子上按设置档位拦截危险 shell 命令。每次调用重读设置，
 * 改档立即生效。**只给普通会话**：成员/后台会话没有可点确认的 UI（扩展自身 fail-open，
 * 但无人值守路径另行显式跳过，见 rpc-manager 的 `skipToolApproval`）。
 */
function toolApprovalBuiltin(): InlineExtension {
  return builtin(TOOL_APPROVAL_BUILTIN_NAME, createToolApprovalExtension());
}

/**
 * 后台命令扩展：`bash_background` / `get_background_job` / `stop_background_job`。
 * 工具立刻返回，命令跑完把输出作为新消息注入会话。**只给普通会话**——与 memory /
 * tool-approval 同口径：成员会话与无人值守会话没有可交互的 UI 与稳定的投递目标。
 */
function backgroundJobsBuiltin(): InlineExtension {
  const jobExtension = createBackgroundJobsExtension();
  // 只换资源名，保证 `-builtin:pi-background-jobs` 能匹配到它（与 memory 同法）。
  return { ...jobExtension, name: BACKGROUND_JOBS_BUILTIN_NAME, builtin: true, replaceable: true };
}

/**
 * 常驻会话（pin）扩展：给 `router` 角色的会话注入分派提示，并在会话启动时把
 * liveness 注册表对齐到磁盘上的 pin 名单（重启后 pin 才不会静默失效）。
 * **只给普通会话**：成员会话不该被 pin，也没有设置页去管。
 */
function pinnedSessionsBuiltin(): InlineExtension {
  const pinnedExtension = createPinnedSessionsExtension();
  return { ...pinnedExtension, name: PINNED_SESSIONS_BUILTIN_NAME, builtin: true, replaceable: true };
}

/**
 * 桌面控制扩展：截图与鼠标键盘工具。**只给普通交互会话**——成员子会话、
 * chat-only / lean 与无人值守无 UI 会话（skipToolApproval 标记）都不装配；
 * 每次执行还重读设置，默认关闭，且输入类动作 fail-closed 等用户确认。
 */
function desktopControlBuiltin(): InlineExtension {
  return builtin(DESKTOP_CONTROL_BUILTIN_NAME, createDesktopControlExtension());
}

export interface PiExtensionBuiltinsOptions {
  /** 既有 subagent controller；缺省（子 agent 被关闭）时团队桥降级为不可派发。 */
  subagentController?: SubagentController;
  /** 成员身份（团队成员子会话）：工厂同步体内注入 env 供 pi-team 构造期捕获。 */
  teamIdentity?: { agentName?: string; teamName?: string };
  /** 测试用：只想要某个扩展时传名字集合。 */
  include?: readonly string[];
  /**
   * 无人值守运行（scheduled 定时任务 / autofix 修复会话）：不挂 pi-tool-approval 与
   * pi-desktop-control —— 没人能点确认，挂住就是故障；桌面控制对无 UI 会话更要
   * fail-closed，显式不装配才不会把确认框排进后台会话的事件流。
   */
  skipToolApproval?: boolean;
}

/** 返回九个 `builtin:` 扩展，顺序与 PI_EXTENSION_BUILTIN_NAMES 一致。 */
export function createPiExtensionBuiltins(options: PiExtensionBuiltinsOptions = {}): InlineExtension[] {
  const include = options.include ? new Set(options.include) : undefined;
  const wants = (name: string) => !include || include.has(name);
  return [
    ...(wants(LSP_BUILTIN_NAME) ? [lspBuiltin()] : []),
    ...(wants(TEAM_BUILTIN_NAME)
      ? [teamBuiltin(options.subagentController, options.teamIdentity)]
      : []),
    ...(wants(PURGE_BUILTIN_NAME) ? [purgeBuiltin()] : []),
    ...(wants(GOAL_BUILTIN_NAME) ? [goalBuiltin()] : []),
    ...(wants(MEMORY_BUILTIN_NAME) ? [memoryBuiltin()] : []),
    ...(wants(TOOL_APPROVAL_BUILTIN_NAME) && !options.skipToolApproval ? [toolApprovalBuiltin()] : []),
    ...(wants(BACKGROUND_JOBS_BUILTIN_NAME) ? [backgroundJobsBuiltin()] : []),
    ...(wants(PINNED_SESSIONS_BUILTIN_NAME) ? [pinnedSessionsBuiltin()] : []),
    ...(wants(DESKTOP_CONTROL_BUILTIN_NAME) && !options.skipToolApproval ? [desktopControlBuiltin()] : []),
  ];
}

export { PI_EXTENSION_BUILTIN_NAMES } from "./pi-extension-names";
export type { PiExtensionBuiltinName } from "./pi-extension-names";
