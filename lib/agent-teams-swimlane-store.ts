/**
 * 泳道快照的磁盘读取 + 团队成员模型的写路径（服务端专用）。
 *
 * 读：从 ~/.pi/agent/teams/<team>/ 读 pi-team 落盘文件并交给 lib/agent-teams-swimlane.ts
 * 的纯投影。
 * 写：只写 config.json 的 members[].model / providerId（改成员模型用），读-改-写整份文件
 * 以保留其余字段；**不碰会话内部状态**（发命令由调用方注入的 deliver 负责）。
 *
 * 路径与 pi-team 对齐（constants.getTeamsDir / teamHelpers.sanitizeName），但不 import
 * pi-team 包：其 package.json exports 只暴露 `.` / `./compat` / `./policy`，internal
 * 模块不可达；这里按同名规则复刻，逻辑简单且稳定。
 *
 * 客户端组件不要 import 本文件（含 node:fs）；只 import lib/agent-teams-swimlane.ts。
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { rename as renamePromise, unlink as unlinkPromise } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import * as lockfile from "proper-lockfile";
import { getPiWebSettingsPath, readStored, updatePiWebSettings } from "./artifact-settings";
import { userHome } from "./user-home";
import { projectVerifiedPlanLifecycleFrame } from "./team-contract/project-plan-lifecycle-frame";
import { readSessionParentSessionId } from "./session-reader";
import {
  projectTeamWorkbench,
  type AcceptedRecordLike,
  type LifecycleEntryLike,
  type MailboxMessageLike,
  type PlanLike,
  type ReceiptLike,
  type RuntimeTicketLike,
  type TeamFileLike,
  type TeamWorkbenchSnapshot,
} from "./agent-teams-swimlane";
import { mergeRosterMembers, readPlanRosterMembers, RosterEvidenceError } from "./agent-teams-roster";
import { readLifecycleSnapshot } from "./agent-teams-team-actions";

/**
 * 团队数据根目录：与 pi-team constants.getTeamsDir 一致（PI_TEAM_DIR 覆盖）。
 * home 用 userHome()（PI_AGENT_HOME 覆盖）以避开 Next 打包期对字面 homedir 的静态求值；
 * 未设覆盖时与 pi-team 的 homedir() 结果相同。
 */
export function teamsRootDir(): string {
  return process.env.PI_TEAM_DIR || join(userHome(), ".pi", "agent", "teams");
}

/** 与 pi-team teamHelpers.sanitizeName 一致：非字母数字转 '-' 并小写。 */
export function sanitizeTeamName(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
}

export function teamDirFor(teamName: string): string {
  return join(teamsRootDir(), sanitizeTeamName(teamName));
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function readLifecycle(teamDir: string): Promise<Record<string, LifecycleEntryLike>> {
  const file = await readJson<{ members?: Record<string, LifecycleEntryLike> }>(join(teamDir, "lifecycle.json"));
  return file?.members ?? {};
}

async function readAccepted(teamDir: string): Promise<AcceptedRecordLike[]> {
  try {
    const raw = await readFile(join(teamDir, "accepted.jsonl"), "utf8");
    const records: AcceptedRecordLike[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as AcceptedRecordLike;
        if (parsed && typeof parsed.member === "string" && typeof parsed.at === "string") records.push(parsed);
      } catch {
        // 撕裂的最后一行：下次追加会另起一行，忽略之。
      }
    }
    return records;
  } catch {
    return [];
  }
}

/**
 * 运行时工单：tickets/<ticketId>.json（pi-team team_ticket 工具写入）。
 * 目录缺失、单个文件损坏/结构不符一律静默跳过；顺序按 createdAt 升序（与 listTickets 一致）。
 */
async function readRuntimeTickets(teamDir: string): Promise<RuntimeTicketLike[]> {
  const dir = join(teamDir, "tickets");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const collected: RuntimeTicketLike[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const ticket = await readJson<RuntimeTicketLike>(join(dir, name));
    if (!ticket || typeof ticket.id !== "string" || typeof ticket.subject !== "string" || !Array.isArray(ticket.assignments)) continue;
    collected.push(ticket);
  }
  return collected.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

/** 已读回执：acks/receipts.jsonl，逐行解析，撕裂/损坏行静默忽略（同 readAccepted 风格）。 */
async function readReceipts(teamDir: string): Promise<ReceiptLike[]> {
  try {
    const raw = await readFile(join(teamDir, "acks", "receipts.jsonl"), "utf8");
    const receipts: ReceiptLike[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as ReceiptLike;
        if (parsed && typeof parsed.messageId === "string" && typeof parsed.reader === "string" && typeof parsed.ackedAt === "number") {
          receipts.push(parsed);
        }
      } catch {
        // 撕裂的最后一行：下次追加会另起一行，忽略之。
      }
    }
    return receipts;
  } catch {
    return [];
  }
}

/** 读取某成员邮箱的 live + history，并把收件人补进 `to`（邮箱是按收件人分目录的）。 */
async function readMemberMessages(teamDir: string, member: string): Promise<MailboxMessageLike[]> {
  const inboxDir = join(teamDir, "inboxes");
  const live = join(inboxDir, `${member}.json`);
  const history = join(inboxDir, `${member}.history.jsonl`);
  const collected: MailboxMessageLike[] = [];

  const liveRaw = await readJson<MailboxMessageLike[]>(live);
  if (Array.isArray(liveRaw)) {
    for (const message of liveRaw) {
      if (message && typeof message.from === "string") collected.push({ ...message, to: member });
    }
  }

  try {
    const raw = await readFile(history, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as MailboxMessageLike;
        if (parsed && typeof parsed.from === "string") collected.push({ ...parsed, to: member });
      } catch {
        // 同上：撕裂行忽略。
      }
    }
  } catch {
    // 无 history 文件。
  }

  return collected;
}

/** 该团队全部成员的邮箱消息（live + history 合并；identity 去重）。 */
async function readAllMessages(teamDir: string, memberNames: readonly string[]): Promise<MailboxMessageLike[]> {
  let inboxFiles: string[] = [];
  try {
    inboxFiles = await readdir(join(teamDir, "inboxes"));
  } catch {
    inboxFiles = [];
  }
  const recipients = new Set<string>(memberNames);
  for (const file of inboxFiles) {
    const match = /^(.*)\.json$/.exec(file);
    if (match) recipients.add(match[1]);
  }

  const all: MailboxMessageLike[] = [];
  for (const recipient of recipients) {
    all.push(...(await readMemberMessages(teamDir, recipient)));
  }

  const seen = new Set<string>();
  const deduped: MailboxMessageLike[] = [];
  for (const message of all) {
    const identity = message.id ? `id:${message.id}` : `${message.from}|${message.timestamp}|${message.text}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    deduped.push(message);
  }
  // history 在 live 之后，时间序不可靠；按 timestamp 稳定排序。时间戳是 ISO
  // 字符串，但时区偏移与精度可以不同（`…+08:00` 与 `…Z`），字符串比较会把
  // 先后排反，所以先解析成毫秒再比。
  const timeOf = (message: MailboxMessageLike): number => {
    const parsed = Date.parse(message.timestamp ?? "");
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  deduped.sort((a, b) => timeOf(a) - timeOf(b));
  return deduped;
}

/** 读取一个团队的泳道快照；团队不存在（无 config.json）返回 null。 */
export async function readTeamWorkbench(teamName: string, options: { messagesLimit?: number } = {}): Promise<TeamWorkbenchSnapshot | null> {
  const teamDir = teamDirFor(teamName);
  const team = await readJson<TeamFileLike>(join(teamDir, "config.json"));
  if (!team || !Array.isArray(team.members)) return null;

  const [plan, lifecycle, accepted, messages, runtimeTickets, receipts] = await Promise.all([
    readJson<PlanLike>(join(teamDir, "plan.json")),
    readLifecycle(teamDir),
    readAccepted(teamDir),
    readAllMessages(teamDir, team.members.map((member) => member.name)),
    readRuntimeTickets(teamDir),
    readReceipts(teamDir),
  ]);

  return projectTeamWorkbench({
    teamName,
    team,
    plan,
    planLifecycle:projectVerifiedPlanLifecycleFrame(team,plan),
    lifecycle,
    accepted,
    messages,
    runtimeTickets,
    receipts,
    generatedAt: new Date().toISOString(),
    ...(options.messagesLimit === undefined ? {} : { messagesLimit: options.messagesLimit }),
  });
}

/** pi-team 未设 PI_SESSION_ID 时写下的占位值（见 docs/agents/agent-teams-upstream-defects.md B1）。 */
export const UNKNOWN_LEAD_SESSION = "unknown-session";

/**
 * 桌面写下的 lead 会话标记文件名（pi-team 从不读它，只归本仓库所有）。
 *
 * 为什么必须有这个文件：`team_create` 现在默认 `spawn=false`（先审后跑，见
 * lib/pi-extension-builtins.ts），此刻**还没有任何成员会话**，磁盘上除了 pi-team 写的
 * 占位 `unknown-session` 之外没有第二份 lead 证据。而计划卡正是靠「lead 会话 → 反查团队」
 * 才出现的（components/ChatWindow.tsx → /api/teams/session/<id>/workbench）——
 * 没有这条记录，用户永远看不到计划、也就永远无法批准，团队卡在组建中。
 */
export const DESKTOP_LEAD_FILE = "desktop-lead.json";

/** 读 lead 标记（不存在/损坏/仍是占位值 → null）。 */
async function readDesktopLeadSession(teamDir: string): Promise<string | null> {
  const raw = await readJson<{ leadSessionId?: unknown }>(join(teamDir, DESKTOP_LEAD_FILE));
  const id = raw && typeof raw.leadSessionId === "string" ? raw.leadSessionId.trim() : "";
  return id && id !== UNKNOWN_LEAD_SESSION ? id : null;
}

/**
 * 写下「这个团队的 lead 是哪个会话」（team_create 成功后由扩展钩子调用）。
 * 只写本仓库自己的文件，绝不改 config.json 的 `leadSessionId` —— pi-team 的
 * `incarnation()` 要求它等于 `process.env.PI_SESSION_ID`（= 占位值），改真值会让
 * 之后所有 `team_plan` 调用 404「Team does not belong to this session」。
 */
export async function writeDesktopLeadSession(
  teamName: string,
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const id = sessionId?.trim();
  if (!id || id === UNKNOWN_LEAD_SESSION) return;
  const root = env.PI_TEAM_DIR || teamsRootDir();
  const teamDir = join(root, sanitizeTeamName(teamName));
  await writeFile(
    join(teamDir, DESKTOP_LEAD_FILE),
    `${JSON.stringify({ leadSessionId: id, updatedAt: Date.now() }, null, 2)}\n`,
    "utf8",
  );
}

/**
 * 团队真实的 lead 会话 id：config 里有可靠值时用它，否则从成员会话反推。
 *
 * 为什么必须反推：pi-team 在 `team_create` 时写 `leadSessionId: process.env.PI_SESSION_ID
 * || 'unknown-session'`，而这个服务端进程从不设置 PI_SESSION_ID（同进程多会话共用一个
 * env，宿主无法安全写入）。于是本机每个团队的 config 都是 `unknown-session`，lead 会话
 * 因此**既显示不出团队条、也打不开团队工作台** —— `/api/teams/session/<lead>/workbench`
 * 按会话 id 反查时永远命中不了。成员会话自己的 `pi-web:subagent` 快照仍然记着真正的
 * lead（`parentSessionId`），那是磁盘上唯一可靠证据。
 */
export async function resolveLeadSessionId(
  team: TeamFileLike,
  lifecycle: Record<string, LifecycleEntryLike>,
  desktopLead: string | null = null,
): Promise<string | null> {
  const recorded = typeof team.leadSessionId === "string" ? team.leadSessionId : "";
  if (recorded && recorded !== UNKNOWN_LEAD_SESSION) return recorded;
  // 桌面自己写的标记优先于反推：spawn=false 的团队没有任何成员会话可反推。
  if (desktopLead && desktopLead !== UNKNOWN_LEAD_SESSION) return desktopLead;
  const memberSessions = Object.values(lifecycle)
    .filter((entry) => typeof entry.sessionFile === "string" && entry.sessionFile.endsWith(".jsonl"));
  for (const entry of memberSessions) {
    try {
      const parent = readSessionParentSessionId(entry.sessionFile as string);
      if (parent && parent !== UNKNOWN_LEAD_SESSION) return parent;
    } catch {
      // 单个成员会话损坏不影响其他成员的反推。
    }
  }
  return null;
}

/**
 * 团队真实的 lead 会话 id（按团队名直接解析）：配置、生命周期都在团队目录里读。
 * 供计划审批 / 兜底提醒这类「只知道团队名、要投递到 lead」的路径使用。
 * `env` 与 `teamsRootDir()` 同口径（PI_TEAM_DIR 覆盖），便于测试注入。
 */
export async function resolveTeamLeadSession(
  teamName: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const root = env.PI_TEAM_DIR || teamsRootDir();
  const teamDir = join(root, sanitizeTeamName(teamName));
  const team = await readJson<TeamFileLike>(join(teamDir, "config.json"));
  if (!team || !Array.isArray(team.members)) return null;
  const [lifecycle, desktopLead] = await Promise.all([
    readLifecycle(teamDir),
    readDesktopLeadSession(teamDir),
  ]);
  return resolveLeadSessionId(team, lifecycle, desktopLead);
}

/**
 * 找到包含该 session 的团队名（供 /api/teams/session/[id]/workbench）。
 * 既认 lead 会话，也认成员会话：成员的 sessionId 可能落在 config 名册里，
 * 也可能只落在 lifecycle.json（成员被派发后才写入），两处都要查。
 */
export async function findTeamBySession(sessionId: string): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(teamsRootDir());
  } catch {
    return null;
  }
  for (const name of names) {
    const teamDir = teamDirFor(name);
    const team = await readJson<TeamFileLike>(join(teamDir, "config.json"));
    if (!team) continue;
    if (team.leadSessionId === sessionId) return name;
    if (Array.isArray(team.members) && team.members.some((member) => member.sessionId === sessionId)) return name;
    const [lifecycle, desktopLead] = await Promise.all([
      readLifecycle(teamDir),
      readDesktopLeadSession(teamDir),
    ]);
    if (Object.values(lifecycle).some((entry) => entry.sessionId === sessionId)) return name;
    if (desktopLead === sessionId) return name;
    // lead 会话：config 的 leadSessionId 多半是 'unknown-session'，用桌面标记 / 成员会话反推。
    if (team.leadSessionId === UNKNOWN_LEAD_SESSION || !team.leadSessionId) {
      const lead = await resolveLeadSessionId(team, lifecycle, desktopLead);
      if (lead === sessionId) return name;
    }
  }
  return null;
}

/**
 * 本机团队名册（供 Agents 面板选择）。
 *
 * `name` 是**目录名**（已 sanitize，稳定，可用于 URL/查表）；`displayName` 是**给人看的名字**，
 * 优先取 config.json 的 team.name（缺失才回退目录名）。两者必须分开：中文团队名「前端重构队」
 * 的目录名是 `------`（sanitizeTeamName 把非 ASCII 全替换成 -），拿目录名当显示名会显示一串横线。
 */
export async function listTeams(): Promise<Array<{
  /** 目录名（sanitize 后，稳定 id）。 */
  name: string;
  /** 显示名：config.json 的 team.name，缺失回退目录名。 */
  displayName: string;
  description: string;
  memberCount: number;
  createdAt: string;
  /** 团队成员的全部会话 id：config 名册 + lifecycle 条目，合并去重（名册在前）。 */
  memberSessionIds: string[];
}>> {
  let names: string[];
  try {
    names = await readdir(teamsRootDir());
  } catch {
    return [];
  }
  const teams = await Promise.all(names.map(async (name) => {
    const teamDir = teamDirFor(name);
    const [team, lifecycle, desktopLead] = await Promise.all([
      readJson<TeamFileLike>(join(teamDir, "config.json")),
      readLifecycle(teamDir),
      readDesktopLeadSession(teamDir),
    ]);
    if (!team) return null;
    const sessionIds = new Set<string>();
    for (const member of team.members ?? []) {
      if (typeof member.sessionId === "string" && member.sessionId) sessionIds.add(member.sessionId);
    }
    for (const entry of Object.values(lifecycle)) {
      if (typeof entry.sessionId === "string" && entry.sessionId) sessionIds.add(entry.sessionId);
    }
    // lead 会话也算「团队会话」：侧栏据此给 lead 行打团队运行点。
    const leadSessionId = await resolveLeadSessionId(team, lifecycle, desktopLead);
    if (leadSessionId) sessionIds.add(leadSessionId);
    const configName = typeof team.name === "string" && team.name ? team.name : "";
    return {
      name,
      displayName: configName || name,
      description: team.description ?? "",
      memberCount: team.members?.length ?? 0,
      createdAt: typeof team.createdAt === "number" ? new Date(team.createdAt).toISOString() : "",
      memberSessionIds: [...sessionIds],
    };
  }));
  return teams.filter((team): team is NonNullable<typeof team> => team !== null);
}

// ─────────────────────────────────────────────────────────────────────────────
// 写路径：改团队成员模型（读-改-写 config.json + 投递 set_model）
// ─────────────────────────────────────────────────────────────────────────────

export interface TeamMemberModelUpdate {
  /** config.json 里成员的 agentId。 */
  memberId: string;
  provider: string;
  modelId: string;
}

/**
 * 一次投递的结果：
 * - applied：已对存活会话执行 set_model，运行态即时生效；
 * - unavailable：会话不在（未派发 / 已死 / parked），发不了命令，只能写文件。
 */
export type MemberModelDelivery = { kind: "applied" } | { kind: "unavailable" };

export interface TeamMemberModelResult {
  memberId: string;
  /** 成员名（取不到为 null）。 */
  name: string | null;
  /** applied=已生效；saved=已保存待复活；failed=失败。 */
  status: "applied" | "saved" | "failed" | "uncertain";
  /** status=failed 时的原因（成员不存在 / 模型不存在 / 命令失败）。 */
  reason?: string;
}

export interface TeamMemberModelIdentity {
  incarnationId: string;
  leadSessionId: string;
}

export interface ApplyTeamMemberModelsOptions {
  teamName: string;
  /** New clients provide the actual workbench incarnation and trusted lead. */
  identity?: TeamMemberModelIdentity;
  updates: readonly TeamMemberModelUpdate[];
  /**
   * 把 set_model 投递到指定会话。会话不可用返回 unavailable；命令失败（如模型不存在）
   * 请直接抛错——错误信息会原样透传进该成员的结果。
   */
  deliver: (sessionId: string, update: { provider: string; modelId: string }) => Promise<MemberModelDelivery>;
}

/**
 * ── 团队文件写原语（#54 起共享）─────────────────────────────────────────────
 *
 * config.json 的变更原语分三层，语义如实、不夸口：
 *
 * 1. `enqueueTeamMutation(key, task)`：进程内 per-key 异步队列。同一 key 的变更
 *    排队串行；前序失败不阻断后续。
 * 2. `mutateTeamConfigFile(teamDir, mutate)`：在上面的队列之内再持 **上游同款文件锁**
 *    （proper-lockfile `config.json.lock`，选项照 pi-team teamHelpers.js:151-160
 *    withTeamFileLock：retries {10, 5ms, 100ms}）——上游官方 `mutateTeamFileAsync`
 *    就守这把锁，所以持锁期间与 pi-team 扩展（lead 会话工具路径）跨进程互斥。
 *    临界区内**重读磁盘最新 config** 再交给 mutate；mutate 返回要写回的 next
 *    （null = 只读）则原子写回（随机临时文件 + rename + Windows 瞬时错误有界重试）。
 *    跨进程口径如实：守锁写者（pi-team mutateTeamFileAsync）真互斥；上游无锁写者
 *    （writeTeamFileAsync 仅建团时用）与独立 pi CLI 的窗口靠锁内重读缓解，pi-team
 *    未来统一走锁即全自动互斥——不宣称对无锁写者完全防护。
 * 3. `withQuotaLock(task)`：teamsRoot 下 `.quota.lock` 文件锁，串行「读全部团队名册
 *    判配额」的桌面写者；pi-team 自己的 checkSpawnLimits 读盘但非原子，残余如实。
 *    注意：锁只包「读盘计数 + 在途预留」这一小步（见 tryReserveTeamWorkerSlot），
 *    **不包起进程**——把 spawn 关在锁里会让全进程一次只能派一个成员（旧实现即如此）。
 */
const TEAM_MUTATION_QUEUES: symbol = Symbol.for("pi-web:teams-mutation-queues");

function teamMutationQueues(): Map<string, Promise<unknown>> {
  const holder = globalThis as Record<symbol, Map<string, Promise<unknown>> | undefined>;
  let queues = holder[TEAM_MUTATION_QUEUES];
  if (!queues) {
    queues = new Map();
    holder[TEAM_MUTATION_QUEUES] = queues;
  }
  return queues;
}

/** per-team 串行原语：同一 key 的异步任务排队互斥；前序失败不阻断后续。 */
export function enqueueTeamMutation<T>(key: string, task: () => Promise<T>): Promise<T> {
  const queues = teamMutationQueues();
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tracked = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tracked);
  void tracked.finally(() => {
    if (queues.get(key) === tracked) queues.delete(key);
  });
  return run;
}

const TEAM_FILE_LOCK_RETRIES = { retries: 10, minTimeout: 5, maxTimeout: 100 } as const;
/** Windows rename 瞬时错误的退避上限（杀软/索引器顶住句柄可长达数秒）。 */
const RENAME_RETRY_MAX_ATTEMPTS = 23;

export interface TeamConfigMutation<T> {
  /**
   * 文件锁临界区内执行：`config` 是**刚从磁盘重读**的最新内容。允许 async（临界区
   * 内可 await lifecycle 等判定——锁持续持有，互斥不破）。
   * 返回 `next` 为要写回的完整 config（null/undefined = 只读不写）。
   * 抛错 = 本次变更不落盘，错误原样透传给调用方。
   */
  mutate: (config: Record<string, unknown>) =>
    | { value: T; next: Record<string, unknown> | null }
    | Promise<{ value: T; next: Record<string, unknown> | null }>;
  /** config.json 不存在/不可读时的错误文案（调用方语境）。 */
  unreadableError: string;
}

/**
 * config.json.lock 文件锁临界区（**不含队列**）：锁内重读最新 config 交给 fn。
 * 上层编排若已在本团队的 `team:<dir>` 队列内，用这个原语做嵌套的 config 临界区
 * （同 key 队列嵌套会死锁，严禁在队列 task 内再走 mutateTeamConfigFile）。
 */
export async function withTeamConfigLock<T>(
  teamDir: string,
  fn: (config: Record<string, unknown>) => { value: T; next: Record<string, unknown> | null } | Promise<{ value: T; next: Record<string, unknown> | null }>,
  unreadableError: string,
  beforeCommit?:()=>Promise<void>,
): Promise<T> {
  const target = join(teamDir, "config.json");
  const release = await lockfile.lock(target, {
    lockfilePath: `${target}.lock`,
    realpath: false,
    retries: { ...TEAM_FILE_LOCK_RETRIES },
  });
  try {
    const config = readTeamConfigSync(teamDir);
    if (!config) throw new Error(unreadableError);
    const previous=beforeCommit?JSON.stringify(config):undefined;
    const { value, next } = await fn(config);
    // 必须在持锁期间 await 写盘（lead 复审核实）：漏 await 会先放锁再写——
    // 与 pi-team 无锁写者竞态、写失败被吞后调用方却当成功。
    if (next) await writeTeamConfigWithRetry(teamDir, next,beforeCommit?async()=>{
      await beforeCommit();
      if(JSON.stringify(readTeamConfigSync(teamDir))!==previous)throw Error("团队名册在提交前已变化。");
    }:undefined);
    return value;
  } finally {
    await release().catch(() => undefined);
  }
}

/**
 * 上游 `mutateTeamFileAsync` 的桌面同款：per-team 队列 + `config.json.lock` 文件锁
 * 内重读-变更-原子写。返回 mutate 的 value；mutate 抛错则整个变更不落盘。
 */
export async function mutateTeamConfigFile<T>(teamDir: string, mutation: TeamConfigMutation<T>): Promise<T> {
  // 队列键统一 `team:<dir>`（lead 裁定）：同团队所有编排（config/成员/工单）串行在
  // 同一条队列上；config.json.lock 文件锁只保护 config 临界区本身。
  return enqueueTeamMutation(`team:${teamDir}`, () =>
    withTeamConfigLock(teamDir, mutation.mutate, mutation.unreadableError));
}

/** teamsRoot 下 `.quota.lock` 文件锁：串行「读全部团队名册判配额」的桌面写者。 */
export async function withQuotaLock<T>(task: () => Promise<T>): Promise<T> {
  const root = teamsRootDir();
  const lockPath = join(root, ".quota.lock");
  // teamsRoot 还不存在（全新机器/刚清空）时，proper-lockfile 的 mkdir 会 ENOENT：
  // 先把根目录建出来，锁才落得下去（空目录对上层语义无影响，读不到团队同样是空名册）。
  await mkdir(root, { recursive: true }).catch(() => undefined);
  // proper-lockfile 要求目标存在：先 wx 落空占位（照 pi-team teamTickets.js:121-123）。
  await writeFile(lockPath, "{}", { encoding: "utf8", flag: "wx" }).catch(() => undefined);
  const release = await lockfile.lock(lockPath, {
    lockfilePath: `${lockPath}.lock`,
    realpath: false,
    retries: { ...TEAM_FILE_LOCK_RETRIES },
  });
  try {
    return await task();
  } finally {
    await release().catch(() => undefined);
  }
}

/**
 * ── 团队并发上限（配额）──────────────────────────────────────────────────────
 *
 * env 名（与 pi-team constants.js 同口径，代码只认这三个）：
 * - `PI_TEAM_MAX_MEMBERS`：每团队 worker 上限（lead 不算，走 resolveLeadNames 排除）；
 * - `PI_TEAM_MAX_GLOBAL_WORKERS`：全进程 worker 上限；`PI_TEAM_MAX_WORKERS` 作为
 *   历史/文档里出现过的同义别名继续认（两个名字曾经并存，读的人不该踩空）；
 * - `PI_TEAM_MAX_SPAWN_CONCURRENCY`：一次批量派成员时同时在起的宿主进程数
 *   （默认 4，见 readTeamSpawnConcurrency）。
 *
 * 取值优先级（高 → 低）：**env → 设置项 `teamQuota`（pi-web/settings.json）→ 默认值**。
 * env 优先是有意的：环境变量是部署侧的硬闸，设置项是界面偏好；反过来一旦界面写过一次
 * 值，部署方就再也收不紧（docs/agent-teams-design.md §8 把 env 当「调紧」手段）。
 * `readTeamQuotaResolution()` 会如实回报每个数字来自哪一层，设置页据此提示，
 * 不会出现「改了设置却不生效」的黑箱。
 */
export const TEAM_QUOTA_DEFAULTS = {
  /**
   * 每团队 16。旧值 12 是「lead 也计数」年代的保守档；现在 lead 已排除，但 12 名
   * worker 仍不够铺开 3–4 条并行泳道（一条泳道常态 lead + 3–4 名 worker），稍微多开
   * 两条就撞墙、整批派发被拒——这正是「多派成员派不进去」的直接原因。16 是
   * 「4 条泳道各 4 人」的实用档，又只有全局 64 的 1/4：单团队失控吃不掉全局。
   */
  perTeamLimit: 16,
  /**
   * 全局 64。=「4 个满编团队同时跑」。单桌面进程跑到 64 个会话是实测能撑住的档位
   * （每会话一个 pi 进程 + RPC 双向管道），再往上先撞的是句柄/内存而不是 CPU，
   * 所以 48–64 之间取值，取 64 让「多团队并行」不被无谓卡住。
   */
  globalLimit: 64,
} as const;

/** 上限的合法区间（设置面校验用；超区间一律拒，不静默夹取）。`0` = 不限，另行放行。 */
export const TEAM_QUOTA_RANGES = {
  perTeamLimit: { min: 1, max: 128 },
  globalLimit: { min: 1, max: 512 },
} as const;

export interface TeamQuotaLimits {
  perTeamLimit: number;
  globalLimit: number;
}

/** 每个数字的来源（设置页展示「这项被 env 顶掉了」用）。 */
export type TeamQuotaLimitSource = "env" | "settings" | "default";

export interface TeamQuotaResolution extends TeamQuotaLimits {
  sources: { perTeamLimit: TeamQuotaLimitSource; globalLimit: TeamQuotaLimitSource };
  /** 生效的 env 名（未生效的层不出现）——错误文案据此给出可执行出路。 */
  envNames: { perTeamLimit: string; globalLimit: string };
}

/** 设置项 `teamQuota` 段（pi-web/settings.json，与 autopilot 段同文件同风格）。 */
export interface TeamQuotaSettings {
  perTeamLimit?: number;
  globalLimit?: number;
}

/** 校验单个上限：必须是区间内的整数，否则 undefined（调用方回落下一层）。 */
export function parseTeamQuotaLimit(value: unknown, key: keyof TeamQuotaLimits): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  // 0 = **不限**。操作者要的是「我说派多少就派多少」，把上限当成必须存在的护栏只会
  // 让一条本来能跑的派发卡在「活跃 34 已超上限 32」上。判据里必须配 `limit > 0` 才拒
  // （见 agent-teams-members 的 per-team 复核与 tryReserveTeamWorkerSlot）。
  if (value === 0) return 0;
  const range = TEAM_QUOTA_RANGES[key];
  if (value < range.min || value > range.max) return undefined;
  return value;
}

/** env 值 → 上限（非数字/非整数一律 undefined；**0 与负数表示不限**，与设置项同义）。 */
function envQuotaLimit(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) return undefined;
  if (value === 0) return 0;
  if (value < 0) return 0;
  return Math.floor(value);
}

/**
 * 读设置项 `teamQuota`。文件缺失/损坏/字段非法 ⇒ 空对象（回落 env/默认，不抛错——
 * 配额读取在派成员的热路径上，读不了设置不该让整个请求 500）。
 */
export function readTeamQuotaSettings(settingsPath: string = getPiWebSettingsPath()): TeamQuotaSettings {
  let stored: Record<string, unknown>;
  try {
    stored = readStored(settingsPath);
  } catch {
    return {};
  }
  const raw = stored.teamQuota;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const settings: TeamQuotaSettings = {};
  const perTeamLimit = parseTeamQuotaLimit(value.perTeamLimit, "perTeamLimit");
  if (perTeamLimit !== undefined) settings.perTeamLimit = perTeamLimit;
  const globalLimit = parseTeamQuotaLimit(value.globalLimit, "globalLimit");
  if (globalLimit !== undefined) settings.globalLimit = globalLimit;
  return settings;
}

/** 写设置项 `teamQuota`（只合并这两个字段，别的段原样保留）；越界抛 RangeError。 */
export function writeTeamQuotaSettings(
  patch: TeamQuotaSettings,
  settingsPath: string = getPiWebSettingsPath(),
): TeamQuotaSettings {
  const current = readTeamQuotaSettings(settingsPath);
  const next: TeamQuotaSettings = { ...current };
  for (const key of ["perTeamLimit", "globalLimit"] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    const range = TEAM_QUOTA_RANGES[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < range.min || value > range.max) {
      throw new RangeError(`${key} 必须是 ${range.min}..${range.max} 的整数（收到 ${JSON.stringify(value)}）`);
    }
    next[key] = value;
  }
  updatePiWebSettings({ teamQuota: next }, settingsPath);
  return next;
}

/** 解析生效上限 + 每个数字的来源（env 覆盖设置项，设置项覆盖默认值）。 */
export function readTeamQuotaResolution(
  env: NodeJS.ProcessEnv = process.env,
  settingsPath: string = getPiWebSettingsPath(),
): TeamQuotaResolution {
  const envPerTeam = envQuotaLimit(env.PI_TEAM_MAX_MEMBERS);
  const envGlobal = envQuotaLimit(env.PI_TEAM_MAX_GLOBAL_WORKERS)
    ?? envQuotaLimit(env.PI_TEAM_MAX_WORKERS);
  // 只有 env 没给足时才读盘：env 全覆盖的热路径不碰文件。
  const settings = envPerTeam !== undefined && envGlobal !== undefined
    ? {}
    : readTeamQuotaSettings(settingsPath);

  const perTeamLimit = envPerTeam ?? settings.perTeamLimit ?? TEAM_QUOTA_DEFAULTS.perTeamLimit;
  const globalLimit = envGlobal ?? settings.globalLimit ?? TEAM_QUOTA_DEFAULTS.globalLimit;
  return {
    perTeamLimit,
    globalLimit,
    sources: {
      perTeamLimit: envPerTeam !== undefined ? "env" : settings.perTeamLimit !== undefined ? "settings" : "default",
      globalLimit: envGlobal !== undefined ? "env" : settings.globalLimit !== undefined ? "settings" : "default",
    },
    envNames: {
      perTeamLimit: "PI_TEAM_MAX_MEMBERS",
      // 生效中的全局 env 名如实回报（两个同义名只报真正被读到的那个）。
      globalLimit: envQuotaLimit(env.PI_TEAM_MAX_GLOBAL_WORKERS) !== undefined
        ? "PI_TEAM_MAX_GLOBAL_WORKERS"
        : "PI_TEAM_MAX_WORKERS|PI_TEAM_MAX_GLOBAL_WORKERS",
    },
  };
}

/** 生效上限（口径对齐 pi-team constants.js：env > 设置项 > 默认，非正回落下一层）。 */
export function readTeamQuotaLimits(
  env: NodeJS.ProcessEnv = process.env,
  settingsPath: string = getPiWebSettingsPath(),
): TeamQuotaLimits {
  const resolution = readTeamQuotaResolution(env, settingsPath);
  return { perTeamLimit: resolution.perTeamLimit, globalLimit: resolution.globalLimit };
}

/** 批量派成员时同时在起的宿主进程数（默认 4；clamp 到 1..globalLimit 之外不管，只防 0）。 */
export function readTeamSpawnConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const value = envQuotaLimit(env.PI_TEAM_MAX_SPAWN_CONCURRENCY);
  // 这里 0 不表示「不限」：并发度不是配额，0 个并发就是「一个都不起」，静默死锁比回落
  // 默认更糟。所以非正值一律回落默认 4，只有上限夹到 1..16。
  if (value === undefined || value <= 0) return 4;
  return Math.min(Math.max(value, 1), 16);
}

/**
 * ── 配额预留（在途账本）─────────────────────────────────────────────────────
 *
 * 「起一个成员」= 宿主 spawn + adopt + 投递，几秒级。旧实现把整批派发塞进
 * `.quota.lock` 里跑，于是**全进程任何时刻只能起一个成员**——这就是「派成员串行」
 * 的真正瓶颈。现在锁内只做「读盘计数 + 在途预留」这一小步，出锁再起进程：
 *
 * - 原子性：读盘计数与在途预留都在 `.quota.lock` 内完成 ⇒ 并发请求看到的
 *   `已用 = 盘上名册 + 在途预留`，不会出现「各自预检都通过 ⇒ 双双 spawn 超卖」；
 * - 预留必须释放：`addOne` 一结束（无论 spawned/failed/respawned）就 release——
 *   spawned 由盘上名册接手计数，failed 已回滚名册，respawned 本来就不占；
 * - 在途账本挂 globalThis（Symbol）：Next 热重载/多 route 模块共用一份，不丢账。
 *
 * 跨进程口径如实：同进程（唯一的桌面服务进程）内由账本保证不超卖；另一个桌面进程
 * 或 pi-team 扩展侧仍可能看到「盘上还没写」的窗口，最终由 pi-team 自己的
 * checkSpawnLimits 迟到真闸兜底，不宣称跨进程完全防护。
 */
const QUOTA_INFLIGHT: symbol = Symbol.for("pi-web:team-quota-inflight");

function quotaInflight(): Set<string> {
  const holder = globalThis as Record<symbol, Set<string> | undefined>;
  let inflight = holder[QUOTA_INFLIGHT];
  if (!inflight) {
    inflight = new Set<string>();
    holder[QUOTA_INFLIGHT] = inflight;
  }
  return inflight;
}

/** 当前进程已判过配额、尚未落成名册的在途成员数（诊断/测试用）。 */
export function quotaInflightCount(): number {
  return quotaInflight().size;
}

/** 放掉一个预留（幂等：重复/未知 id 静默忽略）。 */
export function releaseQuotaSlot(reservationId: string): void {
  quotaInflight().delete(reservationId);
}

export interface QuotaSlotDecision {
  /** false = 全局无余量，调用方应停派并回报 conflict。 */
  granted: boolean;
  /** 判配额那一刻盘上名册的 worker 数（不含在途）。 */
  used: number;
  /** 判配额那一刻的在途数（granted 时**含**本次预留）。 */
  inflight: number;
  limit: number;
  /** granted=true 时持有；addOne 结束后必须 releaseQuotaSlot。 */
  reservationId?: string;
}

/**
 * 原子占一个全局 worker 名额：`.quota.lock` 内读盘计数 + 看在途，够就记一笔预留。
 * 锁只覆盖这一小步（毫秒级），起进程在锁外——并发能力靠这里放开。
 */
export async function tryReserveTeamWorkerSlot(options: {
  globalLimit: number;
  readTotal: () => Promise<number>;
  /** 注入用（测试/自定义锁）；默认 withQuotaLock。 */
  withLock?: <T>(task: () => Promise<T>) => Promise<T>;
}): Promise<QuotaSlotDecision> {
  const withLock = options.withLock ?? withQuotaLock;
  return withLock(async () => {
    // Grants serialize under this lock, but a completing spawn publishes its
    // roster row and releases its reservation outside the lock. Sampling disk
    // first, then inflight, can miss the worker in BOTH snapshots. A count
    // from before each disk read keeps the handoff covered.
    let inflight = quotaInflightCount();
    let used = await options.readTotal();
    if (options.globalLimit > 0 && used + inflight >= options.globalLimit && quotaInflightCount() < inflight) {
      // A reservation ended during the scan (possibly a failed spawn). One
      // fresh sample avoids a spurious "full"; do not loop on a busy roster.
      inflight = quotaInflightCount();
      used = await options.readTotal();
    }
    // `globalLimit <= 0` 表示不限（操作者要「别拦我」）。判据必须显式写 `> 0`：
    // 少了它，0 会让 `used + inflight >= 0` 恒真，把每一次派发都拒掉。
    if (options.globalLimit > 0 && used + inflight >= options.globalLimit) {
      return { granted: false, used, inflight, limit: options.globalLimit };
    }
    const reservationId = randomUUID();
    quotaInflight().add(reservationId);
    return { granted: true, used, inflight: quotaInflightCount(), limit: options.globalLimit, reservationId };
  });
}

/**
 * 读全部团队名册的 worker 数（口径对齐 pi-team countActiveWorkers teamTools.js:34-50，
 * 但 lead 判定升级为 resolveLeadNames 可靠链——改名 lead 不再虚占全局配额）。不可读团队目录阻断配额判定。名册是 **config ∪ plan** 的合并口径（与泳道 buildRoster 一致）：config.json
 * 只在 team_create 写一次，launch 派发的成员只进 plan——只数 config 会让 plan 独有
 * 成员在全局配额里隐身（叠加上游 A2 的跨团队超卖）。仅缺失的 plan.json 算作无计划；损坏必须拒绝 admission。写路径（POST add）必须在 withQuotaLock 内使用；**只读路径（GET workload）直接
 * 调用、不得进 withQuotaLock**——它会落占位文件，GET 必须零写盘（lead 复核）。
 */
export async function readGlobalRosterWorkers(excludeTeamDirName?: string): Promise<{ total: number }> {
  let dirNames: string[];
  try {
    const entries = await readdir(teamsRootDir(), { withFileTypes: true });
    // Files (including the quota target) and its known lock directory are not
    // teams. A symlink may be a team; do not silently ignore its evidence.
    dirNames = entries.filter(entry => entry.name !== ".quota.lock.lock"
      && entry.name !== excludeTeamDirName && (entry.isDirectory() || entry.isSymbolicLink()))
      .map(entry => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { total: 0 };
    throw new RosterEvidenceError();
  }
  // 每团队要读 2 个文件（config.json + plan.json）。串行时 20 个团队 = 40 次 IO 全压在
  // `.quota.lock` 临界区里，锁尾延迟直接拖慢别人的派发；小并发（≤8）读盘把临界区压短，
  // 团队多/成员多时收益线性放大。顺序无关（只求和），并发不改语义。
  const counts = new Array<number>(dirNames.length).fill(0);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(8, dirNames.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= dirNames.length) return;
      const snapshot = await readTeamConfigSnapshot(dirNames[index]!, true);
      if (!snapshot) throw new RosterEvidenceError();
      const leads = resolveLeadNames(snapshot);
      const planMembers = await readPlanRosterMembers(join(teamsRootDir(), dirNames[index]!), true);
      counts[index] = mergeRosterMembers(snapshot.members, planMembers)
        .filter((member) => !leads.has(member.name)).length;
    }
  });
  await Promise.all(workers);
  return { total: counts.reduce((sum, count) => sum + count, 0) };
}

/** config.json 原子写回：随机临时文件（防并发同写一个 temp）+ rename（Windows 瞬时错误有界 **async** 重试，不冻结事件循环）；失败清掉临时。 */
async function writeTeamConfigWithRetry(teamDir: string, config: unknown,beforeRename?:()=>Promise<void>): Promise<void> {
  const target = join(teamDir, "config.json");
  const temp = join(teamDir, `config.json.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    // Windows rename 瞬时错误有界退避：杀软/索引器顶住「刚被换上的文件」句柄
    // （EPERM/EACCES/EBUSY）可长达数秒。**异步退避**（lead 裁定）：Atomics.wait/
    // 同步 sleep 会冻结整个 Node 事件循环（不止单团队）；等待期间锁在手，本团队
    // 队列自然串行，其它团队与请求不受影响。
    for (let attempt = 0; ; attempt += 1) {
      if(beforeRename)await beforeRename();
      try {
        await renamePromise(temp, target);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const transient = code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (attempt >= RENAME_RETRY_MAX_ATTEMPTS || !transient) throw error;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.min(25 * 2 ** attempt, 500));
        });
      }
    }
  } catch (error) {
    await unlinkPromise(temp).catch(() => undefined);
    throw error;
  }
}

/** 同步读 config.json：阶段二的合并基线必须读盘，不能用阶段一的旧快照。 */
function readTeamConfigSync(teamDir: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(teamDir, "config.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 阶段一收集的「要写什么」：落盘所需的最小意图，阶段二据此改**磁盘最新**的 config。 */
interface MemberModelIntent {
  memberId: string;
  name: string;
  provider: string;
  modelId: string;
  /** plan 独有成员追加名册时带的 agentType（existing 成员没有）。 */
  agentType?: string;
  /** 追加条目时的 joinedAt：existing 成员沿用原值，plan 独有成员用 plan.createdAt。 */
  joinedAt: number;
  /** 追加条目时的 cwd：existing 成员沿用原值，plan 独有成员为 ""（沿用旧追加语义）。 */
  cwd: string;
}

/**
 * 阶段二：把意图合并进**锁内重读**的磁盘最新 config.json 并原子写回。
 * 迁移到 `mutateTeamConfigFile`（per-team 队列 + config.json.lock 上游同款文件锁），
 * 与 pi-team 扩展跨进程互斥；合并基线永远是锁内刚读到的盘上内容，先落盘者的改动
 * 不会被旧快照覆盖。行为与旧「同步段」版本等价——互斥从「进程内单线程同步段」
 * 升级为「跨进程文件锁」。
 */
async function persistMergedTeamConfig(teamDir: string, intents: readonly MemberModelIntent[]): Promise<void> {
  await mutateTeamConfigFile(teamDir, {
    unreadableError: "config.json 在保存成员模型时不可读，未写盘",
    mutate: (config) => {
      const rawMembers = config.members;
      if (!Array.isArray(rawMembers)) {
        throw new Error("config.json 在保存成员模型时不可读，未写盘");
      }
      for (const intent of intents) {
        let member = findConfigMember(rawMembers, intent.memberId);
        if (!member) {
          // 名册里没有（plan 独有成员，或阶段一之后被并发移除）：按意图补一条，
          // 幂等由 agentId 命中保证。刻意不写 sessionId（见 applyTeamMemberModelChanges 注释）。
          member = {
            agentId: intent.memberId,
            name: intent.name,
            ...(intent.agentType ? { agentType: intent.agentType } : {}),
            joinedAt: intent.joinedAt,
            cwd: intent.cwd,
          };
          rawMembers.push(member);
        }
        member.model = intent.modelId;
        member.providerId = intent.provider;
      }
      return { value: undefined, next: config };
    },
  });
}

/** 只读解析 config.json 的完整形态（lead 判定链的数据面；不写盘、不加锁）。 */
export interface TeamConfigSnapshot {
  rawName: string;
  /** config 的 leadSessionId（上游 A1 已知可能恒 'unknown-session'——调用方须甄别）。 */
  leadSessionId: string | null;
  members: Array<{ agentId: string; name: string; sessionId?: string }>;
}

/**
 * 读 config.json 的完整快照（含 leadSessionId；团队不存在/损坏返回 null）。
 *
 * 名册容错与 `lib/agent-teams-roster.ts` 的 `readMergedRoster` **同口径**（上一轮只修了
 * 那边，这里漏了）：`agentId` / `name` 单边缺失（老版本 pi-team、手工改过的 config）时
 * 用另一边兜底，只有两边都空才丢。丢掉一条 = 该成员在全局配额（readGlobalRosterWorkers）
 * 与停止/ended 判定里整层隐身，`resolveLeadNames` 的 lead 判定链也会跟着少证据。
 *
 * 复用本函数的调用点（workload / assignments / 成员模型写入）都按 memberId↔name 两列
 * 一起用，单边缺失的条目补全后语义只会更完整，不会改变已有完整条目的取值。
 */
export async function readTeamConfigSnapshot(dirName: string, strict = false): Promise<TeamConfigSnapshot | null> {
  const config = await readJson<Record<string, unknown>>(join(teamsRootDir(), dirName, "config.json"));
  if (!config || !Array.isArray(config.members)) {
    if (strict) throw new RosterEvidenceError();
    return null;
  }
  const members: TeamConfigSnapshot["members"] = [];
  for (const item of config.members) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      if (strict) throw new RosterEvidenceError();
      continue;
    }
    const record = item as Record<string, unknown>;
    const rawId = typeof record.agentId === "string" ? record.agentId : "";
    const rawName = typeof record.name === "string" ? record.name : "";
    // 单边缺失用另一边兜底（与 readMergedRoster 逐字对齐）；两边都空才丢。
    const agentId = rawId || rawName;
    const name = rawName || rawId;
    if (!agentId || !name) {
      if (strict) throw new RosterEvidenceError();
      continue;
    }
    members.push({
      agentId,
      name,
      ...(typeof record.sessionId === "string" && record.sessionId ? { sessionId: record.sessionId } : {}),
    });
  }
  return {
    rawName: typeof config.name === "string" ? config.name : "",
    leadSessionId: typeof config.leadSessionId === "string" && config.leadSessionId ? config.leadSessionId : null,
    members,
  };
}

/** 常量 lead 名（pi-team constants.js TEAM_LEAD_NAME，根导出不含 constants 故本地常量）。 */
export const TEAM_LEAD_NAME = "team-lead";

/**
 * 可靠 lead 判定链（workload 排除与全局配额计数共用同一口径）：
 * ① leadSessionId 与某成员 sessionId 精确相等（且不是上游占位 'unknown-session'）=> 该成员是 lead；
 * ② 名册首位成员（pi-team team_create 恒把 lead 放 members[0]，teamTools.js:261-264）——
 *    **仅在 ① 无证据时回退使用**，避免已知 lead 身份时误伤首位普通 worker；
 * ③ 名为常量 team-lead 的成员恒为 lead。
 * 返回 lead 名集合（可能空——空名册）。
 */
export function resolveLeadNames(snapshot: TeamConfigSnapshot): Set<string> {
  const leads = new Set<string>();
  // ① 有可靠 leadSessionId → member.sessionId 证据：**只排除命中成员**，不再排除
  //    首位（#55 已独立 PASS 的精确链——首位可能是普通 worker）。
  if (snapshot.leadSessionId && snapshot.leadSessionId !== "unknown-session") {
    const bySession = snapshot.members.find((member) => member.sessionId === snapshot.leadSessionId);
    if (bySession) {
      leads.add(bySession.name);
      return leads;
    }
  }
  // ② 无 ① 证据：名字常量回退（恒 lead）。
  for (const member of snapshot.members) {
    if (member.name === TEAM_LEAD_NAME) leads.add(member.name);
  }
  if (leads.size > 0) return leads;
  // ③ 连常量名都没有：建团结构回退（首位恒 lead）。
  const first = snapshot.members[0];
  if (first) leads.add(first.name);
  return leads;
}

/** 在 config.members 原始数组里按 agentId 找成员条目。 */
function findConfigMember(
  members: readonly unknown[],
  memberId: string,
): Record<string, unknown> | undefined {
  return members.find(
    (item): item is Record<string, unknown> =>
      !!item && typeof item === "object" && (item as { agentId?: unknown }).agentId === memberId,
  );
}

/**
 * 改团队成员的模型：把 members[].model / providerId 写进 config.json（其余字段原样
 * 保留），并对存活会话投递 { type: "set_model" }。
 *
 * 分两个阶段，防止「投递等待窗口里的并发写回」用旧快照覆盖别人：
 *
 * - **阶段一（可并发）**：读 config/lifecycle/plan 做校验与投递，只收集「要写什么」
 *   （MemberModelIntent）与逐条结果，不碰盘。投递抛错的成员不进意图——「失败不写盘、
 *   不追加名册」由收集口径保证。
 * - **阶段二（串行）**：per-team 队列内**同步重读**磁盘最新的 config.json，把意图合并
 *   进去再原子写回（见 applyMemberModelIntentsSync）。合并基线是刚读到的盘上内容，
 *   所以先落盘者（另一个 PATCH，或 pi-team 自身的无锁写）的改动不会被旧快照覆盖。
 *
 * 名册口径与投影层 `buildRoster`（#13）一致，统一到 **config.json 为权威名册**：
 * - 成员在 config 里 → 直接更新；
 * - 成员是 plan 独有（team_plan launch 只做 lifecycle.adopt、不写 config）→ **追加**一条
 *   config 名册条目（agentId/name 取自 plan），因为投影里 config.member.model 优先于
 *   plan.runtime.modelId——只写 plan.json 会让新值在界面上不可见。**幂等**：追加后再次
 *   调用按 agentId 命中既有条目，不会重复追加。追加条目**不写 sessionId**（投影优先读
 *   config.sessionId，写死会遮蔽 lifecycle 里后续换新的会话）。
 *
 * 逐条判定（**如实区分，不谎报已生效**）：
 * - config 与 plan 里都找不到该 memberId → failed("成员不存在")；
 * - 有存活会话且未 parked：投递成功 → applied；投递抛错（如 Model not found）
 *   → failed 且**不写盘**（保持 config 与运行态一致），错误原样透传；
 * - 无存活会话 / parked / 未派发：只写盘 → saved（调用方据此显示「已保存待复活」）。
 *
 * 团队不存在（无 config.json）时返回 teamExists=false、results=[]。
 */
export async function applyTeamMemberModelChanges(
  options: ApplyTeamMemberModelsOptions,
): Promise<{ teamExists: boolean; results: TeamMemberModelResult[]; conflict?: boolean }> {
  if (options.identity) return applyScopedTeamMemberModelChanges(options, options.identity);
  const teamDir = teamDirFor(options.teamName);
  const [config, lifecycle, plan] = await Promise.all([
    readJson<Record<string, unknown>>(join(teamDir, "config.json")),
    readLifecycle(teamDir),
    readJson<PlanLike>(join(teamDir, "plan.json")),
  ]);
  const rawMembers = config?.members;
  if (!config || !Array.isArray(rawMembers)) return { teamExists: false, results: [] };

  // 阶段一：校验 + 投递，只收集意图与结果。
  const results: TeamMemberModelResult[] = [];
  const intents: MemberModelIntent[] = [];

  for (const update of options.updates) {
    const existing = findConfigMember(rawMembers, update.memberId);
    const planMember = existing
      ? undefined
      : (plan?.members ?? []).find((item) => item?.id === update.memberId && !!item?.name);

    if (!existing && !planMember) {
      results.push({ memberId: update.memberId, name: null, status: "failed", reason: "成员不存在" });
      continue;
    }

    const name = existing
      ? (typeof existing.name === "string" ? existing.name : null)
      : (planMember?.name ?? null);
    const entry = name ? lifecycle[name] : undefined;
    const sessionIdFromConfig = existing && typeof existing.sessionId === "string" ? existing.sessionId : "";
    const sessionId = (typeof entry?.sessionId === "string" ? entry.sessionId : "") || sessionIdFromConfig;

    let status: TeamMemberModelResult["status"] = "saved";
    if (sessionId && entry?.status !== "parked") {
      try {
        const delivery = await options.deliver(sessionId, { provider: update.provider, modelId: update.modelId });
        status = delivery.kind === "applied" ? "applied" : "saved";
      } catch (error) {
        // 命令失败（例：Model not found）：不进意图，落盘时保持 config 与运行态一致。
        results.push({
          memberId: update.memberId,
          name,
          status: "failed",
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
    }

    // 成功路径才收集意图；plan 独有成员在阶段二追加名册条目（幂等，见
    // applyMemberModelIntentsSync）。带上 plan 的 agentType，否则投影里该成员的角色会
    // 从 plan 值退化成通用 "member"。
    intents.push({
      memberId: update.memberId,
      name: name ?? update.memberId,
      provider: update.provider,
      modelId: update.modelId,
      ...(planMember?.agentType ? { agentType: planMember.agentType } : {}),
      joinedAt: existing && typeof existing.joinedAt === "number"
        ? existing.joinedAt
        : typeof plan?.createdAt === "number" ? plan.createdAt : 0,
      cwd: existing && typeof existing.cwd === "string" ? existing.cwd : "",
    });
    results.push({ memberId: update.memberId, name, status });
  }

  // 阶段二：per-team 队列 + config.json.lock（上游同款文件锁）内重读最新 config、
  // 合并意图、原子写回（Windows 瞬时错误重试）。
  if (intents.length > 0) {
    await persistMergedTeamConfig(teamDir, intents);
    // B5 修复：若团队已有运行中的 plan.json，同步更新 plan.members 与 approvedSnapshot 的
    // runtime（标记 runtimeSource: "human"），防止成员复活或重启后退回旧模型。
    if (plan?.planId && plan.state === "running") {
      const planId = plan.planId;
      try {
        const { setRunningMemberRuntime } = await import("./team-engine");
        for (const intent of intents) {
          await setRunningMemberRuntime(options.teamName, planId, intent.memberId, {
            providerId: intent.provider,
            modelId: intent.modelId,
          }).catch(async () => {
            if (intent.name && intent.name !== intent.memberId) {
              await setRunningMemberRuntime(options.teamName, planId, intent.name, {
                providerId: intent.provider,
                modelId: intent.modelId,
              }).catch(() => undefined);
            }
          });
        }
      } catch {
        // 同步 plan 运行时属 best-effort，不推翻已落盘的 config.json 更新。
      }
    }
  }
  return { teamExists: true, results };
}

const MODEL_SCOPE_CHANGED = "团队或成员身份已变化，请刷新后核对结果";

class MemberModelScopeConflict extends Error {
  constructor() { super(MODEL_SCOPE_CHANGED); }
}

type ScopedModelPlan = PlanLike & { sessionId?: unknown };
interface ScopedModelState {
  config: Record<string, unknown>;
  plan: ScopedModelPlan;
  planId: string;
  lifecycle: Record<string, { sessionId?: string; generation?: number; status?: string }>;
}

async function requireScopedModelState(
  teamName: string,
  identity: TeamMemberModelIdentity,
  expectedPlanId?: string,
  lockedConfig?: Record<string, unknown>,
): Promise<ScopedModelState> {
  const teamDir = teamDirFor(teamName);
  const config = lockedConfig ?? await readJson<Record<string, unknown>>(join(teamDir, "config.json"));
  const plan = await readJson<ScopedModelPlan>(join(teamDir, "plan.json"));
  if (!config || !Array.isArray(config.members) || typeof config.name !== "string"
    || !config.name || sanitizeTeamName(config.name) !== sanitizeTeamName(teamName)
    || typeof config.createdAt !== "number" || !Number.isFinite(config.createdAt)
    || !plan || typeof plan.planId !== "string" || !plan.planId || !Array.isArray(plan.members)
    || plan.incarnationId !== identity.incarnationId || plan.sessionId !== identity.leadSessionId
    || identity.leadSessionId === UNKNOWN_LEAD_SESSION
    || (expectedPlanId !== undefined && expectedPlanId !== plan.planId)) {
    throw new MemberModelScopeConflict();
  }
  // The engine's teamPlanStore.incarnation() derives exactly this fingerprint.
  // A stale plan.json in a recreated directory is NOT current identity evidence.
  const storedLead = config.leadSessionId;
  if (storedLead !== undefined && typeof storedLead !== "string") throw new MemberModelScopeConflict();
  const incarnation = createHash("sha256").update(JSON.stringify([
    config.name, storedLead ?? "", config.createdAt,
  ])).digest("hex");
  if (incarnation !== identity.incarnationId) throw new MemberModelScopeConflict();
  let lifecycle: ScopedModelState["lifecycle"];
  try {
    // Missing lifecycle is valid for never-spawned workers; corrupt evidence is not.
    lifecycle = await readLifecycleSnapshot(teamName, teamDirFor, { strict: true });
  } catch {
    throw new MemberModelScopeConflict();
  }
  // Use the SAME observed config and lifecycle rows (also when config is locked)
  // rather than re-reading a second config and combining different generations.
  const lead = await resolveLeadSessionId(
    config as unknown as TeamFileLike,
    lifecycle as Record<string, LifecycleEntryLike>,
    await readDesktopLeadSession(teamDir),
  );
  if (lead !== identity.leadSessionId) throw new MemberModelScopeConflict();
  return { config, plan, planId: plan.planId, lifecycle };
}

/** Reuse the same current-incarnation evidence for ADD; pin the plan across
 * admission, queued dispatch and guarded recovery. The optional roster target
 * is checked by exact agentId, not merely a reusable display name. */
export async function verifyTeamMemberOperationScope(
  teamName: string,
  identity: TeamMemberModelIdentity,
  expectedPlanId?: string,
  lockedConfig?: Record<string, unknown>,
  target?: { name: string; agentId: string },
  expectedRawName?: string,
): Promise<string> {
  const state = await requireScopedModelState(teamName, identity, expectedPlanId, lockedConfig);
  if (expectedRawName !== undefined && state.config.name !== expectedRawName) throw new MemberModelScopeConflict();
  if (target) {
    const matches = (state.config.members as Array<Record<string, unknown>>).filter(
      item => item && typeof item === "object" && item.name === target.name,
    );
    if (matches.length !== 1 || matches[0].agentId !== target.agentId) throw new MemberModelScopeConflict();
  }
  return state.planId;
}

interface ScopedModelTarget {
  origin: "config" | "plan";
  name: string;
  joinedAt: number;
  cwd: string;
  agentType?: string;
  sessionId: string;
  generation?: number;
  status?: string;
}

function scopedModelTarget(state: ScopedModelState, id: string): ScopedModelTarget | null {
  const members = state.config.members as unknown[];
  const matching = members.filter((item) =>
    item && typeof item === "object" && (item as { agentId?: unknown }).agentId === id,
  );
  const planMatches = state.plan.members?.filter((item) => item?.id === id) ?? [];
  if (matching.length > 1 || planMatches.length > 1) throw new MemberModelScopeConflict();
  const existing = matching[0] as Record<string, unknown> | undefined;
  const planMember = existing ? undefined : planMatches[0];
  if (!existing && !planMember) return null;
  const name = existing
    ? typeof existing.name === "string" ? existing.name : ""
    : planMember?.name ?? "";
  if (typeof name !== "string" || !name) throw new MemberModelScopeConflict();
  const joinedAt = existing ? existing.joinedAt : state.plan.createdAt;
  if (typeof joinedAt !== "number" || !Number.isFinite(joinedAt)) throw new MemberModelScopeConflict();
  // Ambiguous names can otherwise select an unrelated lifecycle session.
  if (members.filter((item) =>
    item && typeof item === "object" && (item as { name?: unknown }).name === name,
  ).length > (existing ? 1 : 0)) throw new MemberModelScopeConflict();
  if (planMember && state.plan.members?.filter((item) => item?.name === name).length !== 1) {
    throw new MemberModelScopeConflict();
  }
  const entry = state.lifecycle[name];
  return {
    origin: existing ? "config" : "plan",
    name,
    joinedAt,
    cwd: typeof existing?.cwd === "string" ? existing.cwd : "",
    ...(planMember?.agentType ? { agentType: planMember.agentType } : {}),
    sessionId: entry?.sessionId || (typeof existing?.sessionId === "string" ? existing.sessionId : ""),
    ...(entry?.generation === undefined ? {} : { generation: entry.generation }),
    ...(entry?.status === undefined ? {} : { status: entry.status }),
  };
}

function sameScopedTarget(a: ScopedModelTarget, b: ScopedModelTarget | null): boolean {
  return !!b && a.origin === b.origin && a.name === b.name && a.joinedAt === b.joinedAt
    && a.sessionId === b.sessionId && a.generation === b.generation && a.status === b.status;
}

/** Exact visible revival target; config wins over same-name plan rows. The
 * scoped path never guesses an ID from a display name or a cached session. */
export async function readScopedReviveTarget(options: {
  teamName: string;
  identity: TeamMemberModelIdentity;
  expectedPlanId?: string;
  expectedRawName: string;
  target: { name: string; memberId: string };
}): Promise<{
  planId: string;
  origin: "config" | "plan";
  joinedAt: number;
  sessionId: string | null;
  generation: number | null;
  status: string | null;
  lifecyclePresent: boolean;
}> {
  const state = await requireScopedModelState(options.teamName, options.identity, options.expectedPlanId);
  if (state.config.name !== options.expectedRawName) throw new MemberModelScopeConflict();
  const member = scopedModelTarget(state, options.target.memberId);
  if (!member || member.name !== options.target.name || member.name === TEAM_LEAD_NAME ||
      member.sessionId === options.identity.leadSessionId ||
      state.config.leadAgentId === options.target.memberId) throw new MemberModelScopeConflict();
  if (member.origin === "config" && state.plan.members?.some(item =>
    item?.id === options.target.memberId && item.name !== options.target.name)) throw new MemberModelScopeConflict();
  const entry = state.lifecycle[member.name];
  if (member.origin === "plan" && member.sessionId) {
    // Do not revive a draft/launching/cancelled projection based on a
    // same-name lifecycle left behind by another member. Modern plans also
    // record approved IDs and the actual launch session; corroborate them
    // when present, preserving older running-plan-only rows.
    if (state.plan.state !== "running") throw new MemberModelScopeConflict();
    const plan = state.plan as ScopedModelPlan & {
      approvedSnapshot?: { members?: unknown };
      launch?: { memberIds?: unknown };
    };
    if (plan.approvedSnapshot !== undefined) {
      const approved = plan.approvedSnapshot?.members;
      if (!Array.isArray(approved)) throw new MemberModelScopeConflict();
      const matches = approved.filter(item => item?.id === options.target.memberId || item?.name === options.target.name);
      if (matches.length !== 1 || matches[0].id !== options.target.memberId || matches[0].name !== options.target.name) {
        throw new MemberModelScopeConflict();
      }
    }
    if (plan.launch?.memberIds !== undefined) {
      const launched = plan.launch.memberIds;
      if (!launched || typeof launched !== "object" || Array.isArray(launched) ||
          (launched as Record<string, unknown>)[options.target.name] !== member.sessionId) throw new MemberModelScopeConflict();
    }
  }
  // The lifecycle entry is where ensureLive reads. If it exists but its
  // session disagrees with the projected config fallback, don't revive that
  // unconfirmed registration based on config alone.
  if (entry && (entry.sessionId || null) !== (member.sessionId || null)) throw new MemberModelScopeConflict();
  return {
    planId: state.planId,
    origin: member.origin,
    joinedAt: member.joinedAt,
    sessionId: member.sessionId || null,
    generation: entry ? entry.generation ?? 0 : null,
    status: entry?.status ?? null,
    lifecyclePresent: !!entry,
  };
}

async function applyScopedTeamMemberModelChanges(
  options: ApplyTeamMemberModelsOptions,
  identity: TeamMemberModelIdentity,
): Promise<{ teamExists: boolean; results: TeamMemberModelResult[]; conflict?: boolean }> {
  const teamDir = teamDirFor(options.teamName);
  const results: TeamMemberModelResult[] = [];
  const attempted = new Set<string>();
  const writePossible = new Set<string>();
  const intents: Array<{ update: TeamMemberModelUpdate; target: ScopedModelTarget }> = [];
  const conflict = () => {
    // A live send may already have changed a session; even successful
    // ack does not establish persistence into the same team generation.
    const completed = new Map(results.map((result) => [result.memberId, result]));
    return {
      teamExists: true, conflict: true,
      results: options.updates.map((update): TeamMemberModelResult => ({
        memberId: update.memberId,
        name: completed.get(update.memberId)?.name ?? null,
        status: attempted.has(update.memberId) || writePossible.has(update.memberId) ? "uncertain" : "failed",
        reason: MODEL_SCOPE_CHANGED,
      })),
    };
  };
  try {
    const initial = await requireScopedModelState(options.teamName, identity);
    const targets = options.updates.map((update) => scopedModelTarget(initial, update.memberId));
    for (const [index, update] of options.updates.entries()) {
      const target = targets[index];
      const current = await requireScopedModelState(options.teamName, identity, initial.planId);
      const now = scopedModelTarget(current, update.memberId);
      if (!target) {
        if (now) throw new MemberModelScopeConflict();
        results.push({ memberId: update.memberId, name: null, status: "failed", reason: "成员不存在" });
        continue;
      }
      if (!sameScopedTarget(target, now)) throw new MemberModelScopeConflict();
      let status: TeamMemberModelResult["status"] = "saved";
      if (target.sessionId && target.status !== "parked") {
        attempted.add(update.memberId);
        try {
          const delivery = await options.deliver(target.sessionId, { provider: update.provider, modelId: update.modelId });
          status = delivery.kind === "applied" ? "applied" : "saved";
          if (delivery.kind === "unavailable") attempted.delete(update.memberId);
        } catch (error) {
          // A transport exception does not establish that set_model did not run.
          results.push({
            memberId: update.memberId, name: target.name, status: "uncertain",
            reason: error instanceof Error ? error.message : String(error),
          });
          const afterError = await requireScopedModelState(options.teamName, identity, initial.planId);
          if (!sameScopedTarget(target, scopedModelTarget(afterError, update.memberId))) {
            throw new MemberModelScopeConflict();
          }
          continue;
        }
        const afterDelivery = await requireScopedModelState(options.teamName, identity, initial.planId);
        if (!sameScopedTarget(target, scopedModelTarget(afterDelivery, update.memberId))) {
          throw new MemberModelScopeConflict();
        }
      }
      intents.push({ update, target });
      results.push({ memberId: update.memberId, name: target.name, status });
    }

    if (intents.length > 0) {
      await mutateTeamConfigFile(teamDir, {
        unreadableError: MODEL_SCOPE_CHANGED,
        mutate: async (config) => {
          const current = await requireScopedModelState(options.teamName, identity, initial.planId, config);
          const members = config.members as unknown[];
          // Validate ALL target evidence before changing any member fields.
          for (const intent of intents) {
            if (!sameScopedTarget(intent.target, scopedModelTarget(current, intent.update.memberId))) {
              throw new MemberModelScopeConflict();
            }
          }
          const latest = await requireScopedModelState(options.teamName, identity, initial.planId);
          for (const intent of intents) {
            if (!sameScopedTarget(intent.target, scopedModelTarget(latest, intent.update.memberId))) {
              throw new MemberModelScopeConflict();
            }
          }
          for (const { update, target } of intents) {
            let member = findConfigMember(members, update.memberId);
            if (!member) {
              // Only a still-present, same-plan-only member can be materialized.
              if (target.origin !== "plan") throw new MemberModelScopeConflict();
              member = {
                agentId: update.memberId, name: target.name,
                ...(target.agentType ? { agentType: target.agentType } : {}),
                joinedAt: target.joinedAt, cwd: target.cwd,
              };
              members.push(member);
            }
            member.model = update.modelId;
            member.providerId = update.provider;
          }
          for (const { update } of intents) writePossible.add(update.memberId);
          return { value: undefined, next: config };
        },
      });
      // B5: require the *current* plan under its own lock before writing. Check
      // after config persistence, too; two independent file locks do not form
      // an atomic cross-file transaction. Never silently retry another plan.
      for (const { update, target } of intents) {
        const check = async () => {
          const current = await requireScopedModelState(options.teamName, identity, initial.planId);
          const now = scopedModelTarget(current, update.memberId);
          // A plan-only member was materialized by this very operation.
          if (!sameScopedTarget({ ...target, origin: "config" }, now)) {
            throw new MemberModelScopeConflict();
          }
          return current;
        };
        const current = await check();
        if (initial.plan.state === "running" && current.plan.state !== "running") {
          throw new MemberModelScopeConflict();
        }
        if (current.plan.state === "running") {
          const candidates = current.plan.members!.filter((member) => member.id === update.memberId || member.name === target.name);
          // Config-only workers are not part of this plan, so no B5 write.
          if (candidates.length === 0) continue;
          if (candidates.length !== 1 || candidates[0].name !== target.name) throw new MemberModelScopeConflict();
          const { setRunningMemberRuntime } = await import("./team-engine");
          await setRunningMemberRuntime(options.teamName, initial.planId, candidates[0].id, {
            providerId: update.provider, modelId: update.modelId,
          }, undefined, {
            incarnationId: identity.incarnationId, sessionId: identity.leadSessionId, memberName: target.name,
            verify: async () => { await check(); },
          });
        }
      }
    }
    // If even a failed delivery was followed by a scope change, return conflict.
    await requireScopedModelState(options.teamName, identity, initial.planId);
    return { teamExists: true, results };
  } catch {
    // Includes I/O failures: do not fabricate a committed save or delivery.
    return conflict();
  }
}
