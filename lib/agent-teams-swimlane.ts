/**
 * 泳道数据投影（pi-web 专属，只读）。
 *
 * 设计文档 docs/agent-teams-design.md §7 定义了给 H5 渲染的 `TeamWorkbenchSnapshot`：
 * 每成员一条水平泳道（y=成员，x=时间），成员事件节点 + 跨泳道流向 + 任务依赖。
 * 本模块把它从 pi-team 落盘的团队文件投影出来，**只读、不改会话内部状态**。
 *
 * 数据来源（~/.pi/agent/teams/<team>/，见 pi-team teamHelpers / teamPlanStore /
 * teamLifecycle / teammateMailbox）：
 *   - config.json     TeamFile（成员名册）
 *   - plan.json       TeamPlanRecord（tasks = 任务依赖图；members 带运行时）
 *   - lifecycle.json  成员运行态（idle/running/parked/aborted）
 *   - inboxes/*.json + *.history.jsonl  邮箱消息（谁→谁）
 *   - accepted.jsonl  验收账本（成员→lead 的交付）
 *   - tickets/<id>.json  pi-team team_ticket 的运行时工单（真实派活与状态）
 *   - acks/receipts.jsonl  消息已读回执（谁确认读过）
 *
 * 纯投影 + 纯布局：本模块**不 import node:fs**，客户端组件（AgentTermsView）与
 * 服务端路由都能安全 import。磁盘读取在 lib/agent-teams-swimlane-store.ts（服务端专用）。
 *
 * 兼容层：快照同时输出 `tasks[]`（lane-diagram.html 消费的 `{id,subject,owner,status,blockedBy}`
 * 形态）与设计文档 §7.1 的 `tickets[]/lanes[]/flows[]/taskAnchors[]`，一份数据喂两种渲染。
 */

import type {PlanLifecycleFrame} from "./team-contract/plan-approval-observation";

// ─────────────────────────────────────────────────────────────────────────────
// 输入：pi-team 落盘结构的结构类型（不 import pi-team，投影保持独立可测）
// ─────────────────────────────────────────────────────────────────────────────

/** config.json 里的成员（子集，够投影用）。 */
export interface TeamFileMemberLike {
  agentId: string;
  name: string;
  agentType?: string;
  model?: string;
  providerId?: string | null;
  providerName?: string;
  effortLevel?: string;
  color?: string;
  joinedAt: number;
  cwd: string;
  worktreePath?: string;
  sessionId?: string;
  isActive?: boolean;
  lastError?: string;
}

/** config.json（TeamFile）。 */
export interface TeamFileLike {
  name: string;
  description?: string;
  createdAt: number;
  leadAgentId: string;
  leadSessionId?: string;
  members: TeamFileMemberLike[];
}

/** plan.json 的成员（带运行时）。 */
export interface PlanMemberLike {
  id: string;
  name: string;
  agentType?: string;
  runtime?: { providerId?: string; modelId?: string; effortLevel?: string };
}

/** plan.json 的任务（依赖图的一环）。 */
export interface PlanTaskLike {
  id: string;
  subject: string;
  description?: string;
  ownerId?: string;
  dependencies: string[];
}

/** plan.json（TeamPlanRecord，取投影需要的字段）。 */
export interface PlanLike {
  planId?: string;
  state?: string;
  revision?: number;
  incarnationId?: string;
  createdAt?: number;
  updatedAt?: number;
  members?: PlanMemberLike[];
  tasks?: PlanTaskLike[];
}

/** lifecycle.json 的成员条目。 */
export type LifecycleStatus = "idle" | "running" | "parked" | "aborted";

export interface LifecycleEntryLike {
  name: string;
  sessionId?: string;
  sessionFile?: string;
  status: LifecycleStatus;
  generation?: number;
  executionId?: string;
  parkedAt?: number;
  updatedAt?: number;
  lastError?: string;
  consecutiveFailures?: number;
  circuitBroken?: boolean;
}

/** 邮箱消息（inboxes/*.json 与 *.history.jsonl）。 */
export interface MailboxMessageLike {
  id?: string;
  from: string;
  /** 收件人：邮箱是按收件人分目录的，读取时由读取器补上（落盘消息体本身没有该字段）。 */
  to?: string;
  text: string;
  timestamp: string;
  read?: boolean;
  color?: string;
  summary?: string;
}

/** accepted.jsonl 的一条验收记录。 */
export interface AcceptedRecordLike {
  member: string;
  sessionId?: string;
  executionId?: string;
  verdict?: string;
  summary?: string;
  result?: string;
  at: string;
}

/**
 * tickets/<ticketId>.json 的运行时工单（pi-team team_ticket 工具写入，取投影需要的字段）。
 * 注意：assignee / subscribers 存的是**成员名**，不是 agentId（与 pi-team 落盘一致）。
 */
export interface RuntimeAssignmentLike {
  id: string;
  /** 成员名（不是 agentId）。 */
  assignee: string;
  status: "pending" | "running" | "ended";
  createdAt: number;
  updatedAt: number;
  result?: string;
  outcome?: "completed" | "failed" | "cancelled";
}

export interface RuntimeTicketLike {
  id: string;
  subject: string;
  description?: string;
  status: "open" | "ended";
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  assignments: RuntimeAssignmentLike[];
  subscribers?: string[];
  dependsOn?: string[];
}

/** acks/receipts.jsonl 的一条已读回执；reader 是成员名。 */
export interface ReceiptLike {
  messageId: string;
  /** 成员名（不是 agentId）。 */
  reader: string;
  ackedAt: number;
}

export interface SwimlaneInput {
  teamName: string;
  team: TeamFileLike;
  plan?: PlanLike | null;
  /** Server-verified plan metadata, captured without a sidecar read. */
  planLifecycle?: PlanLifecycleFrame;
  lifecycle?: Record<string, LifecycleEntryLike>;
  /** 该团队全部邮箱消息（各成员 live + history 合并去重后由调用方提供）。 */
  messages?: MailboxMessageLike[];
  accepted?: AcceptedRecordLike[];
  /** pi-team team_ticket 写入的运行时工单（tickets/<id>.json）；缺省视为无。 */
  runtimeTickets?: RuntimeTicketLike[];
  /** acks/receipts.jsonl 的已读回执；缺省视为无。 */
  receipts?: ReceiptLike[];
  /** 快照生成时间（ISO）；缺省由调用方传入，保持纯函数确定性。 */
  generatedAt?: string;
  /**
   * messages 保留条数上限（尾部，最新的一段）。缺省不截断。
   * 数据/测试审计 A-3：团队跑久了 history.jsonl 线性增长，3 秒轮询会把它整个下发。
   */
  messagesLimit?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// 输出：TeamWorkbenchSnapshot（设计文档 §7.1）+ lane-diagram 兼容的 tasks[]
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 成员在泳道/名册里的状态（由 lifecycle.json 投影；lead 恒 running）。
 * `parked` 是独立态：成员被挂起/停止后进 parked，**不并入 idle**——
 * 否则「停止成员」在界面上看不出生效（用户会以为操作失败）。
 */
export type MemberStatus = "running" | "idle" | "parked" | "completed" | "failed" | "aborted" | "queued";

export interface WorkbenchTeam {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  leadSessionId: string | null;
  status: "forming" | "running" | "finishing" | "completed" | "ended";
  incarnationId: string;
}

export interface WorkbenchMember {
  id: string;
  name: string;
  role: string;
  model: string | null;
  providerName: string | null;
  color: string;
  status: MemberStatus;
  activity: "active" | "idle";
  /**
   * 是否队长（追加字段，语义与 buildRoster 内部判定、color 取 gray、status 恒 running
   * 一致——单一真源）。通信流据此判定「lead → 成员=派工 / 成员 → lead=汇报」。
   */
  isLead: boolean;
  sessionId: string | null;
  cwd: string;
  worktreePath: string | null;
  lastError: string | null;
  consecutiveFailures?: number;
  circuitBroken?: boolean;
  joinedAt: string;
}

export interface WorkbenchAssignment {
  id: string;
  status: "pending" | "running" | "ended";
  /** 承担该派活的成员 agentId；名不在名册时为 null。 */
  memberId: string | null;
  /** 落盘原样的成员名（runtime 票的 assignee；plan 派生时为 owner 名）。 */
  assignee: string;
  sessionId: string | null;
  /**
   * ⚠️ 语义混合的兼容字段，**不要直接当「开始时间」消费**：
   * - plan 派生票：装的是成员 lifecycle 的 updatedAt（该成员「最后一次更新」时刻）；
   * - runtime 票：装的是 assignment 的 createdAt（该派活「开始」时刻）。
   * 同一字段名两种含义——对 plan 票画甘特是错的、对 runtime 票做停滞检测是错的。
   * 需要「最后活动时间」请用 lastActivityAt（语义单一）；需要「开始时间」请另建字段。
   * 此取值保持不变，以兼容未知消费方。
   */
  startedAt: string | null;
  /**
   * 最后一次活动时间（ISO，取底层记录的毫秒时间戳；无来源时为 null）。语义单一，可放心消费：
   * - runtime 票：assignment.updatedAt（该派活最后更新时间；RuntimeAssignmentLike 有该字段）；
   * - plan 派生票：成员 lifecycle.updatedAt（该成员最后更新时刻）。
   * 「停滞检测」应基于这里，而不是 startedAt。
   */
  lastActivityAt: string | null;
  result: string | null;
  outcome: "completed" | "failed" | "cancelled" | null;
  /** Exact runtime assignment record vs a planning-derived compatibility row.
   * Absent on old saved snapshots: merged rows then have unverified origin. */
  evidenceOrigin?: "runtime" | "plan";
}

export interface WorkbenchTicket {
  id: string;
  subject: string;
  description: string;
  ownerId: string | null;
  status: "open" | "ended";
  dependencies: string[];
  /** Runtime admission dependencies; separate from visual union with the plan.
   * null means malformed evidence, absent means old projection/plan-only. */
  runtimeDependencies?: string[] | null;
  assignments: WorkbenchAssignment[];
  /** 来源：plan 任务派生、pi-team 运行时工单、或两者合并（同 id）。 */
  source: "plan" | "runtime" | "merged";
  /** 创建时间（ISO 字符串，取底层记录的毫秒时间戳；不可用时为空串）。用于泳道内追加式排序。 */
  createdAt: string;
}

export type SwimlaneEventType = "spawn" | "task" | "message" | "report";

export interface SwimlaneEvent {
  seq: number;
  at: string;
  type: SwimlaneEventType;
  /** 事件摘要（中文可读）。 */
  detail: string;
  /** task 事件：任务 ID。 */
  taskId?: string;
  /** message 事件：来源与去向。 */
  from?: string;
  to?: string;
  text?: string;
}

export interface WorkbenchLane {
  memberId: string;
  name: string;
  role: string;
  color: string;
  status: MemberStatus;
  events: SwimlaneEvent[];
}

export interface WorkbenchFlow {
  from: string;
  to: string;
  at: string;
  text: string;
  kind: "message" | "report";
  ticketId?: string;
  state?: string;
}

export interface WorkbenchTaskAnchor {
  ticketId: string;
  memberId: string;
  status: "pending" | "in_progress" | "completed" | "aborted";
  messageId: string | null;
  timestamp: string;
}

/** acks/receipts.jsonl 投影出的已读回执；reader 为成员名，readerId 为映射后的 agentId（不在名册则 null）。 */
export interface WorkbenchReceipt {
  messageId: string;
  reader: string;
  readerId: string | null;
  ackedAt: string;
}

/**
 * 通信流（C6）消费的一条消息（**追加字段**，先前只有 flows[]/lanes[].events[] 的粗投影）。
 *
 * 数据来源：邮箱 messages（inboxes/*.json + *.history.jsonl 合并去重后的投影输入）。
 * 与 flows[] 的区别：本数组保留 message.id（供回执对齐）、kind、recipients 与从结构化
 * text 里解析出的 protocolType/taskId——这四样是 flows[] 缺的（p0-recon Q4 结论）。
 *
 * 字段语义（全部如实，缺失不编造）：
 * - `to`：收件人成员名；未知为空串；广播为 "*"（落盘按收件人分目录，读取器补 to）。
 * - `recipients`：收件人列表。当前投影只有单一 `to`（store 按 message.id 去重后一条消息
 *   只对应一个收件人目录），故最多一项；保留数组形态以兼容未来多收件人广播。
 * - `kind`：direct / broadcast（to="*"）/ system（无 from）。
 * - `protocolType`：text 为 JSON 对象且带字符串 type 时的该 type（如 idle_notification、
 *   task_assignment）；否则省略。这是「结构化协议消息未解析」的补足（p0-recon Q4 建议）。
 * - `taskId`：text JSON 载荷里的 taskId（如派工信封）；否则省略。
 */
export interface WorkbenchMessage {
  id: string;
  from: string;
  to: string;
  recipients: string[];
  kind: "direct" | "broadcast" | "system";
  text: string;
  summary?: string;
  timestamp: string;
  color?: string;
  taskId?: string;
  protocolType?: string;
}

/** lane-diagram.html 消费的扁平任务形态（cc-haha agentTeamsModel 对齐）。 */
export interface WorkbenchTask {
  id: string;
  subject: string;
  owner: string;
  status: "pending" | "in_progress" | "completed";
  blockedBy: string[];
}

export interface TeamWorkbenchSnapshot {
  version: 1;
  generatedAt: string;
  team: WorkbenchTeam;
  /** Optional for older snapshots and invalid/unavailable plan metadata. */
  planLifecycle?: PlanLifecycleFrame;
  members: WorkbenchMember[];
  tickets: WorkbenchTicket[];
  lanes: WorkbenchLane[];
  flows: WorkbenchFlow[];
  taskAnchors: WorkbenchTaskAnchor[];
  /** lane-diagram.html 直接消费的兼容数组（由 tickets 投影）。 */
  tasks: WorkbenchTask[];
  /** acks/receipts.jsonl 的已读回执（新增字段，不影响既有字段语义）。 */
  receipts: WorkbenchReceipt[];
  /**
   * 邮箱消息的通信流投影（新增字段，按 timestamp 升序，保持投影输入顺序）。
   * 供 components/AgentTeams/AgentTeamsCommunicationFeed 消费；不影响既有字段语义。
   * 超过 `messagesLimit` 时只保留**最新**的 N 条（尾部）。
   */
  messages: WorkbenchMessage[];
  /** messages 是否因超过上限被截断（截断后 messages 只剩最新的一段）。 */
  messagesTruncated: boolean;
  /**
   * 任务列表的**派生内容版本**（对 tickets 的稳定序列化做哈希）。
   *
   * 与 cc-haha `readTaskListSnapshot()` 的 `revision` 不是一回事：那边是**写侧单调计数器**
   * （`bumpTaskListRevisionLocked`），内容没变也可能因别的票被改而 +1，所以能排出先后；
   * 这里只读到落盘文件的只读投影，没有写侧计数器，只能用内容哈希 —— 它只回答
   * 「任务列表变没变」，回答不了「变了几次」。轮询去重、回放对账、UI 跳过无变化的重渲染
   * 都够用；要真版本号需 pi-team 在 `tickets/` 下补一个 revision 文件
   * （见 docs/agents/tasklist-gap-matrix.md G8）。
   */
  taskListRevision: string;
  /**
   * 整份快照的**内容指纹**（除 `generatedAt` 外全部字段的稳定哈希）。
   *
   * 为什么不能复用 `taskListRevision`：它只哈希 **tickets**（见上方注释），刻意排除
   * messages / members / lanes / receipts。拿它做整帧去重会把通信流涷住——新消息到达时
   * `taskListRevision` 不变，帧就不追加，AgentTeamsCommunicationFeed 永远看不到新发言。
   * 所以需要这个覆盖全量的指纹。
   *
   * 两个消费口：
   * 1. `hooks/useTeamTimeline.ts` 的 `appendTeamSnapshot` 按它去重（因 `version` 恒为 1，
   *    `generatedAt` 每轮更新，旧口径的去重条件在生产环境永不成立）。
   * 2. `app/api/teams/[team]/workbench` 的 `?since=` 条件请求（命中即 304）。
   */
  contentHash: string;
}

/**
 * 由 tickets 算出 `taskListRevision`（纯函数，客户端可安全调用）。
 *
 * **现状：没有任何消费者。** 全仓只有这里产出、以及 `contentHash` 把它算进整帧指纹
 * （而 `contentHash` 本来就整份 hash 了 tickets，等于重复）。留着是因为「任务列表变没变」
 * 这个信号将来有用，但别再往 docstring 里写「轮询去重/回放对账/UI 跳重渲染都用它」——
 * 那是承诺，不是现状（去重走 `contentHash`，回放对账走 `frameKey`）。
 *
 * 只纳入**会影响画布/统计**的字段：id / status / ownerId / dependencies / 每条 assignment 的
 * id·status·outcome·assignee·memberId·startedAt·lastActivityAt / createdAt / source。
 * subject、description、thread、mandates 一律不参与 —— leader 改文案不该触发全量重渲染。
 *
 * 序列化必须**无歧义**：依赖与 assignment 都用 JSON 数组而不是 `join(",")` / `join("|")`。
 * 旧写法有两个洞：`["a,b"]` 与 `["a","b"]` 摘要相同（分隔符碰撞），而依赖**没排序**导致
 * `["a","b"]` 与 `["b","a"]` 被当成两次不同内容（误报）——画布行序按 `createdAt`、
 * 泳道锚点按 `source`，这两个字段以前没进表，改了画面却摘要不变。
 *
 * 双 32 位 FNV-1a 累加（target 是 ES2017，不能用 BigInt 字面量）：64 位抗碰撞对
 * 「几百张票的变更检测」绰绰有余，而快照体积只多 16 个 hex 字符。
 */
export function deriveTaskListRevision(
  tickets: readonly WorkbenchTicket[],
): string {
  const byId = (left: { id: string }, right: { id: string }): number =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  const canonical = [...tickets]
    .sort(byId)
    .map((ticket) => {
      const assignments = [...ticket.assignments]
        .sort(byId)
        .map((assignment) => [
          assignment.id,
          assignment.status,
          assignment.outcome ?? "",
          assignment.assignee,
          assignment.memberId ?? "",
          assignment.startedAt ?? "",
          assignment.lastActivityAt ?? "",
        ]);
      return [
        ticket.id,
        ticket.status,
        ticket.ownerId ?? "",
        // JSON 数组 + 排序：既不会被分隔符碰撞，也不会因依赖书写顺序不同而误报。
        JSON.stringify([...ticket.dependencies].sort()),
        JSON.stringify(ticket.runtimeDependencies === null ? null : ticket.runtimeDependencies === undefined ? "legacy" : [...ticket.runtimeDependencies].sort()),
        JSON.stringify(assignments),
        ticket.createdAt,
        ticket.source,
      ].join("\u001f");
    })
    .join("\u001e");
  let forward = 0x811c9dc5;
  let reverse = 0x85ebca6b;
  for (let index = 0; index < canonical.length; index += 1) {
    const code = canonical.charCodeAt(index);
    forward = Math.imul(forward ^ code, 0x01000193) >>> 0;
    reverse = Math.imul(reverse ^ (code + index), 0xc2b2ae35) >>> 0;
  }
  return `${forward.toString(16).padStart(8, "0")}${reverse.toString(16).padStart(8, "0")}`;
}

/**
 * 由一份「除 generatedAt / contentHash 外」的快照算出整帧内容指纹。
 *
 * 与 `deriveTaskListRevision` 同款双 32 位 FNV-1a（target ES2017，不能用 BigInt 字面量）。
 * 入参必须是**已定序**的投影数组（本文件内的投影天然确定性），否则同一内容会算出不同指纹。
 *
 * 覆盖字段：team / members / tickets / lanes / flows / taskAnchors / tasks / receipts /
 * messages / messagesTruncated / taskListRevision。**新增快照字段时必须同步加入**，
 * 漏加的表现是「那个字段变了但 UI 不刷新」。
 */
export function deriveSnapshotContentHash(
  snapshot: Omit<TeamWorkbenchSnapshot, "generatedAt" | "contentHash">,
): string {
  const canonical = JSON.stringify([
    snapshot.version,
    snapshot.team,
    snapshot.members,
    snapshot.tickets,
    snapshot.lanes,
    snapshot.flows,
    snapshot.taskAnchors,
    snapshot.tasks,
    snapshot.receipts,
    snapshot.messages,
    snapshot.messagesTruncated,
    snapshot.taskListRevision,
    snapshot.planLifecycle??null,
  ]);
  let forward = 0x811c9dc5;
  let reverse = 0x85ebca6b;
  for (let index = 0; index < canonical.length; index += 1) {
    const code = canonical.charCodeAt(index);
    forward = Math.imul(forward ^ code, 0x01000193) >>> 0;
    reverse = Math.imul(reverse ^ (code + index), 0xc2b2ae35) >>> 0;
  }
  return `${forward.toString(16).padStart(8, "0")}${reverse.toString(16).padStart(8, "0")}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 纯投影
// ─────────────────────────────────────────────────────────────────────────────

const PALETTE = ["blue", "green", "purple", "orange", "teal", "pink", "red"];

/** 成员组内配色：显式 color 优先，其次按名册顺序取调色板，lead 固定 gray。 */
function colorForMember(member: { color?: string }, index: number, isLead: boolean): string {
  if (member.color) return member.color;
  if (isLead) return "gray";
  return PALETTE[(index - 1 + PALETTE.length) % PALETTE.length];
}

/** pi-team 生命周期态 → 泳道成员态（lead 恒 running；parked 保持独立态，不并入 idle）。 */
function toMemberStatus(status: LifecycleStatus | undefined, isLead: boolean): MemberStatus {
  if (isLead) return "running";
  switch (status) {
    case "running":
      return "running";
    case "aborted":
      return "aborted";
    case "parked":
      return "parked";
    case "idle":
    case undefined:
      return "idle";
    default:
      return "queued";
  }
}

/** 从目标时间是否较新推断活动态；无更新时间按 idle。 */
function activityOf(status: MemberStatus): "active" | "idle" {
  return status === "running" ? "active" : "idle";
}

function isoFromMillis(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : "";
}

/**
 * 把「成员名 → 该成员是否有验收记录」建成集合，用于判定 ticket 是否 ended。
 * accepted.jsonl 的 member 是成员名。
 */
function acceptedMembers(
  accepted: readonly AcceptedRecordLike[],
  lifecycle: Record<string, LifecycleEntryLike>,
): Set<string> {
  const names = new Set<string>();
  for (const record of accepted) {
    const current = lifecycle[record.member];
    // Older name-only records remain a display approximation, but an
    // explicitly scoped receipt cannot certify a different current session.
    if (record.sessionId !== undefined && record.sessionId !== current?.sessionId) continue;
    if (record.executionId !== current?.executionId) continue;
    if (record.verdict === undefined || record.verdict === "pass") names.add(record.member);
    else names.delete(record.member); // Latest relevant non-pass supersedes.
  }
  return names;
}

/**
 * 把 plan 成员 id 映射到名册成员 id（按 name 对齐）。名册已合并 config + plan，
 * 因此 plan 独有成员也能解析到自己的 memberId（见 buildRoster 的合并裁决）。
 */
function buildPlanMemberIdMap(
  members: readonly WorkbenchMember[],
  plan: PlanLike | null | undefined,
): Map<string, string> {
  const byName = new Map(members.map((member) => [member.name, member.id]));
  const map = new Map<string, string>();
  for (const planMember of plan?.members ?? []) {
    const memberId = byName.get(planMember.name);
    if (memberId) map.set(planMember.id, memberId);
  }
  return map;
}

/**
 * 合成名册：以 config.json 的成员为基准，把 plan.members 里「config 里没有的同名成员」追加在后。
 *
 * 为什么要合并：config.json 只在 `team_create` 时写一次；而 `team_plan launch` 派发成员只做
 * lifecycle.adopt、**从不写 config.json**，于是这些成员按 config 遍历时在泳道/编队带/名册/
 * 团队状态里完全不可见。tickets 早已做过 plan+runtime 合并，成员侧漏了这一层，属投影层自身
 * 的不一致。⚠️ 这是投影层对症——根因在 pi-team 的 launch 不写名册（外部包，我们改不了）。
 *
 * 合并裁决（成员身份按 name 对齐，与 tickets 的「同 id 运行时覆盖派生」不同）：
 * - 同名成员以 **config 为准**（身份 agentId、顺序、显式 color），plan 仅补 model/provider 缺口；
 * - plan 独有成员追加在后，memberId 取 plan 成员 id（plan 与 config 是两套 id 命名空间），
 *   若该 id 已被占用则追加 `#n` 后缀保证唯一（确定性）；
 * - 没有 plan.members 时结果与改动前逐字段等价。
 */
function buildRoster(
  team: TeamFileLike,
  plan: PlanLike | null | undefined,
  lifecycle: Record<string, LifecycleEntryLike>,
): WorkbenchMember[] {
  const members: WorkbenchMember[] = [];
  const seenNames = new Set<string>();
  const usedIds = new Set<string>();

  team.members.forEach((member, index) => {
    const isLead = member.name === team.leadAgentId || index === 0;
    const entry = lifecycle[member.name];
    const planMember = (plan?.members ?? []).find((item) => item.name === member.name);
    const status = toMemberStatus(entry?.status, isLead);
    members.push({
      id: member.agentId,
      name: member.name,
      role: member.agentType ?? (isLead ? "orchestrator" : "member"),
      model: member.model ?? planMember?.runtime?.modelId ?? null,
      // plan 侧没有 providerName，退用其 providerId（近似口径，仅供展示）。
      providerName: member.providerName ?? planMember?.runtime?.providerId ?? null,
      color: colorForMember(member, index, isLead),
      status,
      activity: activityOf(status),
      isLead,
      sessionId: member.sessionId ?? entry?.sessionId ?? null,
      cwd: member.cwd,
      worktreePath: member.worktreePath ?? null,
      lastError: member.lastError ?? entry?.lastError ?? null,
      ...(typeof entry?.consecutiveFailures === "number" ? { consecutiveFailures: entry.consecutiveFailures } : {}),
      ...(entry?.circuitBroken ? { circuitBroken: true } : {}),
      joinedAt: isoFromMillis(member.joinedAt),
    });
    seenNames.add(member.name);
    usedIds.add(member.agentId);
  });

  (plan?.members ?? []).forEach((planMember, offset) => {
    if (!planMember.name || seenNames.has(planMember.name)) return;
    const index = team.members.length + offset;
    const isLead = planMember.name === team.leadAgentId;
    const entry = lifecycle[planMember.name];
    const status = toMemberStatus(entry?.status, isLead);
    let id = planMember.id || planMember.name;
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}#${suffix}`)) suffix += 1;
      id = `${id}#${suffix}`;
    }
    members.push({
      id,
      name: planMember.name,
      role: planMember.agentType ?? (isLead ? "orchestrator" : "member"),
      model: planMember.runtime?.modelId ?? null,
      providerName: planMember.runtime?.providerId ?? null,
      color: colorForMember({}, index, isLead),
      status,
      activity: activityOf(status),
      isLead,
      sessionId: entry?.sessionId ?? null,
      cwd: "",
      worktreePath: null,
      lastError: entry?.lastError ?? null,
      ...(typeof entry?.consecutiveFailures === "number" ? { consecutiveFailures: entry.consecutiveFailures } : {}),
      ...(entry?.circuitBroken ? { circuitBroken: true } : {}),
      joinedAt: isoFromMillis(plan?.createdAt),
    });
    seenNames.add(planMember.name);
    usedIds.add(id);
  });

  return members;
}

/**
 * 从消息文本里解析结构化协议载荷的 type / taskId。
 *
 * pi-team 把结构化载荷（idle_notification / task_assignment 等）以 JSON 存在 message.text，
 * 旧投影把它当纯文本、kind 只有粗粒度 message/report。这里直通 type 与 taskId，供通信流
 * 分类（p0-recon Q4 建议：结构化 type 在投影层解析，不换数据源）。文本不是 JSON 对象或无
 * 可解析字段时返回空对象——绝不编造。
 */
function parseProtocolMeta(text: string): { protocolType?: string; taskId?: string } {
  const raw = (text ?? "").trim();
  if (!raw.startsWith("{") || !raw.endsWith("}")) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const type = typeof record.type === "string" && record.type.trim() ? record.type.trim() : undefined;
    const taskId = typeof record.taskId === "string" && record.taskId.trim() ? record.taskId.trim() : undefined;
    return {
      ...(type ? { protocolType: type } : {}),
      ...(taskId ? { taskId } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * 纯投影：把团队名册 + 计划 + 生命周期 + 邮箱 + 验收账本投影成泳道快照。
 * 不读磁盘、不改任何外部状态。
 */
export function projectTeamWorkbench(input: SwimlaneInput): TeamWorkbenchSnapshot {
  const {
    teamName,
    team,
    plan = null,
    planLifecycle,
    lifecycle = {},
    messages = [],
    accepted = [],
    runtimeTickets = [],
    receipts = [],
    generatedAt = "",
    messagesLimit,
  } = input;

  const members = buildRoster(team, plan, lifecycle);

  const memberById = new Map(members.map((member) => [member.id, member]));
  const memberByName = new Map(members.map((member) => [member.name, member]));
  const planMemberIds = buildPlanMemberIdMap(members, plan);
  const acceptedNames = acceptedMembers(accepted, lifecycle);

  // ── tickets[]：plan.tasks 派生 + pi-team 运行时工单（tickets/<id>.json）合并 ──
  // 派生票在前；运行时独有的票（id 不与 plan 任务重复）按 createdAt 升序追加在后；
  // 同 id 时运行时的 assignments / status 覆盖派生值。没有运行时票时结果与改动前等价。
  const tasks = plan?.tasks ?? [];
  /**
   * 成员级 accept 信号的适用边界（D4-2 返工，verifier-b 探针实锤后由 lead 裁定 B'）。
   *
   * accepted.jsonl 只有成员名、没有票 id（teamTools.js appendAccepted 落盘形态：
   * member/sessionId/summary/result/at），所以「成员被验收过」对 plan 派生票只能是
   * **成员粒度近似**：成员一次 team_accept 会把名下全部 plan 派生票标 ended。
   * 这个近似何时可信？——**该成员没有任何更细的 runtime 证据时**。只要成员名下存在
   * 任何 runtime assignment（tickets/<id>.json 的 assignments[].assignee 按成员名
   * 匹配），票的真相就走下方同 id merge 的 per-ticket 路径，成员级 accept 不得越权
   * 去标 ended；只有成员**完全没有** runtime 证据时（全 plan-only 团队的常态）才
   * 回落近似——否则这类团队会显示 0% 完成，比近似更糟。
   *
   * ⚠️ 本项是**展示层近似**：不写任何数据、不改 pi-team 落盘。此前两版收窄
   * （runtimeTaskIds 按**票 id** 排除）被 verifier-b 判假修——有 runtime 认领的票
   * 本就被同 id merge 覆盖，条件等价于改动前；真实失真面（plan-only 票）恒不受该
   * 条件影响。按**成员名**判定才是把失真面真正关掉的口径。
   */
  const runtimeClaimedNames = new Set(
    runtimeTickets.flatMap((runtime) => (runtime?.assignments ?? []))
      .map((assignment) => (typeof assignment?.assignee === "string" ? assignment.assignee : ""))
      .filter(Boolean),
  );
  const baseTickets: WorkbenchTicket[] = tasks.map((task) => {
    const ownerId = task.ownerId ? planMemberIds.get(task.ownerId) ?? null : null;
    const owner = ownerId ? memberById.get(ownerId) : undefined;
    const entry = owner ? lifecycle[owner.name] : undefined;
    const ended = Boolean(
      owner
      && acceptedNames.has(owner.name)
      && !runtimeClaimedNames.has(owner.name),
    );
    const assignments: WorkbenchAssignment[] = [];
    if (owner) {
      assignments.push({
        id: `${task.id}-1`,
        status: ended ? "ended" : owner.status === "running" ? "running" : "pending",
        memberId: owner.id,
        assignee: owner.name,
        sessionId: owner.sessionId,
        startedAt: isoFromMillis(entry?.updatedAt) || null,
        lastActivityAt: isoFromMillis(entry?.updatedAt) || null,
        result: null,
        outcome: null,
        evidenceOrigin: "plan",
      });
    }
    return {
      id: task.id,
      subject: task.subject,
      description: task.description ?? "",
      ownerId,
      status: ended ? "ended" : "open",
      dependencies: [...(task.dependencies ?? [])],
      assignments,
      source: "plan" as const,
      // plan 任务不带逐条创建时间，取整份计划的创建时间；同值再由 id 自然序兜底。
      createdAt: isoFromMillis(plan?.createdAt),
    };
  });

  const ticketById = new Map(baseTickets.map((ticket) => [ticket.id, ticket]));
  /** 落盘的 assignee（成员名）→ 名册成员；名不在名册则 undefined。 */
  const memberForName = (name: string | undefined): WorkbenchMember | undefined =>
    name ? memberByName.get(name) : undefined;

  const orderedRuntime = [...runtimeTickets].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  for (const runtime of orderedRuntime) {
    if (typeof runtime?.id !== "string" || !runtime.id) continue;
    const assignments: WorkbenchAssignment[] = (runtime.assignments ?? []).map((assignment) => {
      const member = memberForName(assignment.assignee);
      return {
        id: assignment.id,
        status: assignment.status,
        memberId: member?.id ?? null,
        assignee: assignment.assignee,
        sessionId: member?.sessionId ?? null,
        startedAt: isoFromMillis(assignment.createdAt) || null,
        lastActivityAt: isoFromMillis(assignment.updatedAt) || null,
        result: assignment.result ?? null,
        outcome: assignment.outcome ?? null,
        evidenceOrigin: "runtime",
      };
    });
    const runtimeDependencies = runtime.dependsOn === undefined ? []
      : Array.isArray(runtime.dependsOn) && runtime.dependsOn.every(id => typeof id === "string" && !!id.trim())
        ? [...new Set(runtime.dependsOn)] : null;
    const existing = ticketById.get(runtime.id);
    if (existing) {
      // 同 id：运行时的 assignments/status 覆盖派生值，其余（subject/依赖）保留计划口径。
      // 但**只覆盖非空**：pi-team `createTicket` 的 assignees 是可选参数（assignments 可为 []），
      // 无条件覆盖会把计划票「谁在做、做到哪」整条抹掉 —— 画布随即从 running 跳回可认领，
      // 而 runtime 侧根本没提供任何替代信息。空数组视为「运行时没表态」，保留计划口径。
      if (assignments.length > 0) {
        existing.assignments = assignments;
      } else if (runtime.status === "ended") {
        // 单向保护的另一半：runtime 的空 assignments 只说明「没提供新派活」，**不说明**
        // 「旧派活还活着」。票已经 ended、却把计划侧那条 running 派活留着，会造出任何单一
        // 来源都不存在的状态「已完成 + 进行中」——画布挂「1 项进行中」并发徽标、进度条画成
        // 比例未知、成员检查器与 `idleMemberIds` 把这位**已经干完活**的成员永久算忙
        // （他从此不再出现在调度建议的候选里）。所以票结束时要一并收尾保留的派活。
        existing.assignments = existing.assignments.map((item) =>
          item.status === "running" || item.status === "pending"
            ? { ...item, status: "ended" as const, outcome: null }
            : item);
      }
      if (runtimeDependencies?.length) {
        const mergedDeps = new Set([...existing.dependencies, ...runtimeDependencies]);
        existing.dependencies = [...mergedDeps];
      }
      existing.status = runtime.status;
      existing.runtimeDependencies = runtimeDependencies;
      existing.source = "merged";
      if (existing.ownerId === null) {
        existing.ownerId = assignments.find((item) => item.memberId)?.memberId ?? null;
      }
      continue;
    }
    const ticket: WorkbenchTicket = {
      id: runtime.id,
      subject: runtime.subject ?? "",
      description: runtime.description ?? "",
      ownerId: assignments.find((item) => item.memberId)?.memberId ?? null,
      status: runtime.status,
      dependencies: runtimeDependencies ?? [],
      runtimeDependencies,
      assignments,
      source: "runtime",
      createdAt: isoFromMillis(runtime.createdAt),
    };
    baseTickets.push(ticket);
    ticketById.set(ticket.id, ticket);
  }
  const tickets = baseTickets;

  // ── taskAnchors[]：每个有主的 ticket 锚到成员 lane ──────────────────────────
  /** 票内是否有 running 的派活（运行时票的主信号；派生票此时与 owner.status 等价）。 */
  const hasRunning = (ticket: WorkbenchTicket): boolean =>
    ticket.assignments.some((assignment) => assignment.status === "running");
  const anchorStatusOf = (ticket: WorkbenchTicket, owner: WorkbenchMember | undefined): WorkbenchTaskAnchor["status"] => {
    if (ticket.status === "ended") return "completed";
    if (hasRunning(ticket)) return "in_progress";
    if (owner?.status === "aborted") return "aborted";
    return "pending";
  };
  const taskAnchors: WorkbenchTaskAnchor[] = tickets
    .filter((ticket): ticket is WorkbenchTicket & { ownerId: string } => ticket.ownerId !== null)
    .map((ticket) => {
      const owner = memberById.get(ticket.ownerId);
      const entry = owner ? lifecycle[owner.name] : undefined;
      const assignmentTime = ticket.assignments.map((item) => item.startedAt).filter(Boolean).sort().at(-1);
      return {
        ticketId: ticket.id,
        memberId: ticket.ownerId,
        status: anchorStatusOf(ticket, owner),
        messageId: null,
        timestamp: isoFromMillis(entry?.updatedAt) || assignmentTime || "",
      };
    });

  // ── flows[]：邮箱消息（谁→谁）+ 验收报告（成员→lead）────────────────────────
  const flows: WorkbenchFlow[] = [];
  /**
   * 成员 → 该成员名下**最后一张**票的 id（tickets 顺序 = plan 顺序 + runtime 追加序）。
   * 口径固化（D4-7，经 v2 裁定）：邮箱消息与验收记录都不携带票 id，flow 的 ticketId
   * 只能是「收/发方成员名下某张票」的**近似**——成员多票时后写覆盖，恒指向最后一张。
   * 消费方（泳道 flow 连线）须把它当「该成员当前工作的票」提示，不是消息的精确归属；
   * 要精确归属需 pi-team 在消息/验收落盘里记 ticketId（上游契约，桌面侧改不了）。
   */
  const ticketIdByMember = new Map<string, string>();
  for (const ticket of tickets) {
    if (ticket.ownerId) ticketIdByMember.set(ticket.ownerId, ticket.id);
  }
  for (const message of messages) {
    const to = message.to ?? "";
    const toId = memberByName.get(to)?.id;
    flows.push({
      from: message.from,
      to,
      at: message.timestamp,
      text: message.summary ?? message.text,
      kind: "message",
      ...(toId && ticketIdByMember.has(toId) ? { ticketId: ticketIdByMember.get(toId) } : {}),
    });
  }
  for (const record of accepted) {
    const fromId = memberByName.get(record.member)?.id;
    flows.push({
      from: record.member,
      to: team.leadAgentId,
      at: record.at,
      text: record.summary ?? record.result ?? (record.verdict && record.verdict !== "pass" ? record.verdict : "已交付"),
      kind: "report",
      ...(fromId && ticketIdByMember.has(fromId) ? { ticketId: ticketIdByMember.get(fromId) } : {}),
    });
  }

  // ── lanes[]：每成员一条；事件归「发起方」lane（与设计文档 §7.1 示例一致）──
  const lanes: WorkbenchLane[] = members.map((member) => {
    const events: Omit<SwimlaneEvent, "seq">[] = [];
    events.push({ at: member.joinedAt, type: "spawn", detail: `${member.name} 加入团队` });
    // 任务没有自己的时间戳：锚在计划创建/更新时间，退化到该成员生命周期更新时间，
    // 保证 lane 内顺序是「spawn → 领任务 → 消息/交付」而不是把任务排到最后。
    const taskAnchor = isoFromMillis(plan?.createdAt)
      || isoFromMillis(plan?.updatedAt)
      || isoFromMillis(lifecycle[member.name]?.updatedAt);
    for (const ticket of tickets) {
      if (ticket.ownerId !== member.id) continue;
      // plan 派生票没有自己的时间戳，沿用原锚点；运行时票用其最早的派活开始时间。
      const at = ticket.source === "plan"
        ? taskAnchor
        : ticket.assignments.map((item) => item.startedAt).filter((value): value is string => Boolean(value)).sort()[0] || taskAnchor;
      events.push({ at, type: "task", detail: ticket.subject, taskId: ticket.id });
    }
    for (const message of messages) {
      if (message.from !== member.name) continue;
      const to = message.to ?? "";
      if (!to) continue;
      events.push({ at: message.timestamp, type: "message", detail: message.summary ?? message.text, from: member.name, to, text: message.text });
    }
    for (const record of accepted) {
      if (record.member !== member.name) continue;
      events.push({ at: record.at, type: "report", detail: record.summary ?? record.result ?? (record.verdict && record.verdict !== "pass" ? record.verdict : "已交付"), from: member.name, to: team.leadAgentId, text: record.result ?? "" });
    }
    const sorted = events
      .map((event, index) => ({ ...event, index }))
      .sort((a, b) => {
        const atA = a.at || "9999";
        const atB = b.at || "9999";
        if (atA !== atB) return atA < atB ? -1 : 1;
        return a.index - b.index;
      });
    return {
      memberId: member.id,
      name: member.name,
      role: member.role,
      color: member.color,
      status: member.status,
      events: sorted.map((event, seq) => ({ ...event, seq: seq + 1 })),
    };
  });

  // ── tasks[]：lane-diagram.html 兼容（按依赖深度分行）─────────────────────────
  const compatTasks: WorkbenchTask[] = tickets.map((ticket) => {
    const owner = ticket.ownerId ? memberById.get(ticket.ownerId) : undefined;
    const status: WorkbenchTask["status"] = ticket.status === "ended"
      ? "completed"
      : hasRunning(ticket)
        ? "in_progress"
        : "pending";
    return {
      id: ticket.id,
      subject: ticket.subject,
      owner: owner?.name ?? "",
      status,
      blockedBy: [...ticket.dependencies],
    };
  });

  // ── receipts[]：acks/receipts.jsonl 的已读回执（reader 成员名 → agentId）────
  const receiptItems: WorkbenchReceipt[] = receipts
    .filter((receipt) => receipt && typeof receipt.messageId === "string" && typeof receipt.reader === "string")
    .map((receipt) => ({
      messageId: receipt.messageId,
      reader: receipt.reader,
      readerId: memberByName.get(receipt.reader)?.id ?? null,
      ackedAt: isoFromMillis(receipt.ackedAt),
    }))
    .sort((a, b) => (a.ackedAt < b.ackedAt ? -1 : a.ackedAt > b.ackedAt ? 1 : 0));

  // ── messages[]：邮箱消息的通信流投影（新增）─────────────────────────────────
  // 保留 id（回执对齐）、kind、recipients 与结构化 protocolType/taskId——flows[] 缺的四样。
  // 排序沿用输入顺序（store 已按 timestamp 升序稳定排序），组件再反转成最新在上。
  // 超过 messagesLimit 时只投影**最新**的 N 条（尾部），并置 messagesTruncated（A-3）。
  const boundedMessages = messagesLimit !== undefined && messagesLimit >= 0 && messages.length > messagesLimit
    ? messages.slice(messages.length - messagesLimit)
    : messages;
  const messagesTruncated = boundedMessages !== messages;
  const projectedMessages: WorkbenchMessage[] = boundedMessages.map((message) => {
    const text = message.text ?? "";
    const to = message.to ?? "";
    const meta = parseProtocolMeta(text);
    const kind: WorkbenchMessage["kind"] = to === "*"
      ? "broadcast"
      : !message.from
        ? "system"
        : "direct";
    // id 缺失时用与 store 去重同口径的稳定身份（from|timestamp|text），保证跨帧 id 稳定。
    const id = message.id && message.id.trim()
      ? message.id
      : `mail:${message.from}|${message.timestamp}|${text}`;
    return {
      id,
      from: message.from,
      to,
      recipients: to ? [to] : [],
      kind,
      text,
      timestamp: message.timestamp,
      ...(message.summary ? { summary: message.summary } : {}),
      ...(message.color ? { color: message.color } : {}),
      ...meta,
    };
  });

  /**
 * 团队阶段派生。
 *
 * 票是主信号，但**票不是唯一的收尾方式**：`team_create` 直接派活、从头到尾没用过
 * `team_plan` / `team_ticket` 的团队，tickets 恒为 0。这类团队原先恒判 `forming`，
 * 于是团队条永远显示「组建中」、还每 3 秒轮询不止（isActiveTeamPhase 只看 forming/
 * running/finishing），已经交付完了也停不下来。缺票时按生命周期的真实终态收尾：
 * 全员 idle/parked/aborted（即都不在跑）且至少有人被验收过 → completed；全员已
 * 离开（parked/aborted）但没人验收 → ended。名字用 members 的 status（投影后的
 * MemberStatus），与界面上展示的成员态同源。
 */
function deriveTeamStatus(
  tickets: readonly WorkbenchTicket[],
  plan: PlanLike | null | undefined,
  members: readonly WorkbenchMember[],
  lifecycle: Record<string, LifecycleEntryLike>,
  accepted: readonly AcceptedRecordLike[],
): WorkbenchTeam["status"] {
  const roster = members.filter((member) => !member.isLead);
  const active = roster.some((member)=>member.status==="running"||member.status==="queued");
  if (tickets.length > 0) {
    const ended = tickets.filter((ticket) => ticket.status === "ended").length;
    if (ended === tickets.length) {
      // The client stops polling on terminal phases. Closing a ticket
      // does not settle the host run that reported it, nor does it settle
      // a still-launching plan. Keep the team's live strip alive.
      if(active||plan?.state==="launching")return "finishing";
      // Plan-derived closure is backed by the accepted-member projection.
      // Runtime closure alone does not certify success: failed or unknown
      // assignment outcomes cannot be promoted, and a cancellation is only
      // superseded if another assignment actually completed.
      const successful=tickets.every(ticket=>ticket.source==="plan"||
        (ticket.assignments.some(a=>a.outcome==="completed")&&ticket.assignments.every(a=>
          a.status==="ended"&&(a.outcome==="completed"||a.outcome==="cancelled"))));
      return successful?"completed":"ended";
    }
    if (plan?.state === "running" && ended > 0) return "finishing";
    if (plan?.state === "draft" || plan?.state === "review_pending") return "forming";
    return "running";
  }
  // 无票：先看成员是否真的被派发过——lifecycle 里没有非 lead 成员，就还是组建中
  // （刚建团队 / 派发失败 / plan 独有成员尚未 launch 都落在这一档）。
  const dispatched = roster.filter((member) => lifecycle[member.name] !== undefined);
  if (dispatched.length === 0) return "forming";
  if(plan?.state==="launching")return "running";
  // 全员都停了（idle / parked / aborted 都是「不在跑」）才算收尾；验收过 → completed，
  // 否则（成员自己跑完、lead 还没签收）→ ended。
  const allSettled = dispatched.every((member) => member.status !== "running" && member.status !== "queued");
  if (!allSettled) return plan?.state === "draft" || plan?.state === "review_pending" ? "forming" : "running";
  const names = acceptedMembers(accepted, lifecycle);
  return dispatched.some(member => names.has(member.name)) ? "completed" : "ended";
}

  // 先组出除 generatedAt / contentHash 外的快照，再补指绞——
  // 指绞必须能看到全部语义字段（含 messages），否则新发言不会触发新帧。
  const body = {
    version: 1 as const,
    taskListRevision: deriveTaskListRevision(tickets),
    team: {
      id: teamName,
      name: team.name || teamName,
      description: team.description ?? "",
      createdAt: isoFromMillis(team.createdAt),
      leadSessionId: team.leadSessionId ?? null,
      status: deriveTeamStatus(tickets, plan, members, lifecycle, accepted),
      incarnationId: plan?.incarnationId ?? teamName,
    },
    ...(planLifecycle?{planLifecycle}:{}),
    members,
    tickets,
    lanes,
    flows,
    taskAnchors,
    tasks: compatTasks,
    receipts: receiptItems,
    messages: projectedMessages,
    messagesTruncated,
  };
  return {
    ...body,
    generatedAt,
    contentHash: deriveSnapshotContentHash(body),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 纯布局（lane canvas）：y=成员，x=时间。渲染层只消费坐标，不做数学。
// ─────────────────────────────────────────────────────────────────────────────

export const LANE_LABEL_WIDTH = 200;
export const EVENT_SPACING = 170;
export const EVENT_WIDTH = 140;
export const EVENT_HEIGHT = 44;
export const LANE_HEIGHT = 76;
export const LANE_GAP = 18;
const TIME_ORIGIN = LANE_LABEL_WIDTH + 24;

export interface LaidOutEvent {
  seq: number;
  at: string;
  type: SwimlaneEventType;
  detail: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LaidOutLane {
  memberId: string;
  name: string;
  role: string;
  status: MemberStatus;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  events: LaidOutEvent[];
}

export interface LaidOutFlow {
  from: string;
  to: string;
  kind: "message" | "report";
  text: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
}

export interface SwimlaneLayout {
  lanes: LaidOutLane[];
  flows: LaidOutFlow[];
  width: number;
  height: number;
  columns: number;
}

/**
 * 纯布局：每个成员一行（lane），行内事件按时间序从左到右排。跨泳道流向的几何仍
 * 在这里给出（`flows`，快照数据的一部分），但**时间轴视觉不再画这些曲线**：消息
 * 流向改由编队带的总线飞行承担（`lib/agent-teams-flight.ts`），一次一条，避免同一
 * 通道被多根曲线糊住。
 */
export function layoutSwimlanes(snapshot: TeamWorkbenchSnapshot): SwimlaneLayout {
  const columns = Math.max(1, ...snapshot.lanes.map((lane) => lane.events.length));

  const lanes: LaidOutLane[] = snapshot.lanes.map((lane, rowIndex) => {
    const y = rowIndex * (LANE_HEIGHT + LANE_GAP);
    const events: LaidOutEvent[] = lane.events.map((event, columnIndex) => ({
      seq: event.seq,
      at: event.at,
      type: event.type,
      detail: event.detail,
      x: TIME_ORIGIN + columnIndex * EVENT_SPACING,
      y: y + (LANE_HEIGHT - EVENT_HEIGHT) / 2,
      width: EVENT_WIDTH,
      height: EVENT_HEIGHT,
    }));
    return {
      memberId: lane.memberId,
      name: lane.name,
      role: lane.role,
      status: lane.status,
      color: lane.color,
      x: 0,
      y,
      width: TIME_ORIGIN + columns * EVENT_SPACING,
      height: LANE_HEIGHT,
      events,
    };
  });

  const laneByMember = new Map(lanes.map((lane) => [lane.memberId, lane]));
  const laneByName = new Map(snapshot.members.map((member) => [member.name, laneByMember.get(member.id)]));

  /**
   * The event on a lane closest to `at`, so a flow leaves and lands at the
   * point in time it actually happened. Falls back to the lane's last event,
   * then to the time origin — an event-less lane still gets a usable anchor.
   */
  const anchorOf = (lane: LaidOutLane | undefined, at: string): LaidOutEvent | undefined => {
    if (!lane || lane.events.length === 0) return undefined;
    const target = Date.parse(at);
    if (!Number.isFinite(target)) return lane.events[lane.events.length - 1];
    let best = lane.events[0];
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const event of lane.events) {
      const delta = Math.abs(Date.parse(event.at) - target);
      if (Number.isFinite(delta) && delta < bestDelta) {
        best = event;
        bestDelta = delta;
      }
    }
    return best;
  };

  const flows: LaidOutFlow[] = snapshot.flows.map((flow) => {
    const sender = laneByName.get(flow.from);
    const receiver = laneByName.get(flow.to);
    const fromAnchor = anchorOf(sender, flow.at);
    const toAnchor = anchorOf(receiver, flow.at);
    // 起点：发送方在该时刻的事件右缘（没有事件时从时间轴原点出发）。
    const fromX = fromAnchor ? fromAnchor.x + fromAnchor.width : TIME_ORIGIN;
    const fromY = sender ? sender.y + LANE_HEIGHT / 2 : 0;
    // 终点：收件方在该时刻的事件左缘。**不能**用 `fromX + EVENT_SPACING`——
    // 那个值只与发送方有关，收件方在第几列、是否在同一时刻，它一概不知，
    // 画出来是一小段悬空的弧线，谁也不连（「消息传递/流水线」看不清的真因）。
    // 收件方没事件时落到该泳道在当前时刻的下一格，至少保证箭头指向收件方。
    const toX = toAnchor
      ? toAnchor.x
      : Math.max(fromX + EVENT_SPACING / 2, TIME_ORIGIN + EVENT_SPACING / 2);
    const toY = receiver ? receiver.y + LANE_HEIGHT / 2 : fromY;
    return {
      from: flow.from,
      to: flow.to,
      kind: flow.kind,
      text: flow.text,
      fromX,
      fromY,
      toX,
      toY,
    };
  });

  return {
    lanes,
    flows,
    width: TIME_ORIGIN + columns * EVENT_SPACING + 24,
    height: Math.max(lanes.length * (LANE_HEIGHT + LANE_GAP), LANE_HEIGHT),
    columns,
  };
}
