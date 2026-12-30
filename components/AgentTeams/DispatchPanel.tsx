"use client";

/**
 * 调度建议与一键调度动作面板（#58，#55 第二段）。
 *
 * 数据：GET /api/teams/[team]/workload（v5 稳定契约，design-54.md §一.0）——
 * 只读建议，独立 fetch、失败只在本面板降级提示，**不阻断原画布**（泳道/编队带/
 * 统计头零依赖本面板）；无新定时器，刷新随快照节奏（snapshotStamp）+ 手动按钮。
 *
 * 动作（lead 拍板的硬边界）：系统只检测与建议；首分配/pending-orphan 改派/加成员
 * 一律用户两段式显式确认后才 POST；running（含 orphan-running）永不出现建议，
 * 面板底部固定说明「先等完成或先停旧任务」（如实禁用而非假成功）；按钮在途禁双击
 * （clientRequestId + 逐行在途闸）；消费 delivery.outcome 如实渲染——woken 只写
 * 「已投递，唤醒中」，绝不写「已执行」；未确认回执保留工单级锁，不提供重试。
 * 仅核对完整 echo 的 scope_changed 可手动成功刷新后重审；不自动重发。
 *
 * 并发口径（「多派成员、多并发」）：派发闸是**逐行**的，不是面板级的。
 * 以前 execute 与 submitMembers 共用一个面板级单飞 ref：任一行在途时，其他行的
 * 「确认」/「重试」都直接 return（连提示都没有），20 条建议只能一条条串着点，等于
 * 把「多并发」按死在 UI 上。现在：
 *   - 同一行在途 → 该行按钮禁用（防重复派活，幂等只是兜底）；
 *   - 不同行 → 可同时在途，受 DISPATCH_MAX_CONCURRENCY 与 DISPATCH_GAP_MS 约束；
 *   - 批量「全部派发」= 一次性第二段确认，然后按同一并发池扇出，逐行结果各自落地；
 *   - 加成员一次可提交多个名字（POST members 单请求上限 8，超出自动分块并发，
 *     块失败只标该块成员，绝不中断其余块）。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AssignmentReceiptReadback } from "./AssignmentReceiptReadback";
import { createPortal } from "react-dom";
import { canStartTeamRuntimeMembers, runtimeCanStartMembers, teamRuntimeControlKey, useTeamRuntimeControlEntry, type TeamRuntimeScope } from "@/hooks/useTeamRuntimeControlStore";
import { MemberStartRecovery, useMemberStartRecovery } from "./MemberStartRecovery";
import { confirmMemberStarts, holdMemberStarts, readMemberStartEvidence } from "./member-start-evidence";
import { useI18n } from "@/hooks/useI18n";
import { AppSelect } from "@/components/AppSelect";
import type { TranslationParams } from "@/lib/i18n/types";
import {
  ASSIGNMENT_EVIDENCE_KEY, beginAssignmentEvidence, blockingEvidence, evidenceScope,
  finishAssignmentEvidence, isEvidenceRunning, readAssignmentEvidence, reviewAssignmentConflict,
  subscribeAssignmentEvidence, validAssignmentIdentity, validAssignmentTarget,
  type AssignmentEvidence, type AssignmentIdentity, type AssignmentOutcome, type AssignmentReceiptEvidence, type AssignmentTarget,
} from "./dispatch-evidence";
export type { AssignmentTarget } from "./dispatch-evidence";

/** v5 稳定契约（design-54.md §一.0）：workload 只读响应。 */
export interface WorkloadMember {
  name: string;
  state: "running" | "pending" | "idle" | "orphan";
  runningCount: number;
  pendingCount: number;
}
export interface WorkloadOrphan {
  ticketId: string;
  assignmentId: string;
  assignee: string;
  status: "pending" | "running";
}
export interface DispatchSuggestion {
  kind: "assign" | "reassign" | "add-member";
  ticketId: string;
  assignmentId?: string;
  fromMember?: string;
  toMember?: string;
  /** 后端真实契约：毫秒时间戳（number）。改派请求体原样带回，route 校验
   *  typeof === "number" 且与票面 updatedAt 全等（design-54 v5 / lib 实现）。 */
  expectedUpdatedAt?: number;
  reason: string;
}
export interface WorkloadQuota {
  perTeamLimit: number;
  globalLimit: number;
  rosterWorkers: number;
  globalWorkers: number;
}
export interface WorkloadResponse {
  members: WorkloadMember[];
  orphans: WorkloadOrphan[];
  suggestions: DispatchSuggestion[];
  quota: WorkloadQuota;
  /** Absent on older servers; never infer an empty blocker list in that case. */
  dependencyBlocks?: Array<{ticketId:string;dependencies:Array<{dependencyId:string;state:"missing"|"open"}>}>;
}

export function validWorkload(value: unknown): value is WorkloadResponse {
  const data=value as WorkloadResponse|null|undefined;
  if(!data||!Array.isArray(data.members)||!Array.isArray(data.orphans)||!Array.isArray(data.suggestions)||
    !data.quota||![data.quota.perTeamLimit,data.quota.globalLimit,data.quota.rosterWorkers,data.quota.globalWorkers].every(Number.isFinite))return false;
  if(!data.members.every(m=>m&&typeof m.name==="string"&&!!m.name&&["running","pending","idle","orphan"].includes(m.state)))return false;
  if(!data.suggestions.every(s=>s&&typeof s.ticketId==="string"&&!!s.ticketId&&
    ["assign","reassign","add-member"].includes(s.kind)&&typeof s.reason==="string"&&
    (s.kind!=="reassign"||(typeof s.assignmentId==="string"&&!!s.assignmentId&&Number.isFinite(s.expectedUpdatedAt)))))return false;
  if(data.dependencyBlocks!==undefined){
    if(!Array.isArray(data.dependencyBlocks)||data.dependencyBlocks.some(block=>!block||typeof block.ticketId!=="string"||!block.ticketId
      ||!Array.isArray(block.dependencies)||block.dependencies.length===0
      ||block.dependencies.some(dep=>!dep||typeof dep.dependencyId!=="string"||!dep.dependencyId||!["missing","open"].includes(dep.state))))return false;
    const blocked=new Set(data.dependencyBlocks.map(block=>block.ticketId));
    if(blocked.size!==data.dependencyBlocks.length||data.suggestions.some(s=>blocked.has(s.ticketId)))return false;
  }
  return new Set(data.suggestions.map(suggestionRowKey)).size===data.suggestions.length;
}

/** v5：成员名进邮箱文件路径，格式后端强校验；前端先同款校验避免无效请求。 */
export const MEMBER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 同一时刻允许在途的派发请求数：多行并发，但不把后端（票锁 + 邮箱投递）打成尖峰。 */
export const DISPATCH_MAX_CONCURRENCY = 3;
/** 相邻两条派发请求的最小起点间隔（毫秒）：把并发起点错开，避免瞬时 burst。 */
export const DISPATCH_GAP_MS = 120;
/**
 * POST /members 单请求携带的成员数。
 *
 * route 的两代契约：早期只收 1..8（超了整单 400），现在放宽到 64
 * （lib/agent-teams-members.ts 的 MAX_BATCH_ADD_MEMBERS，批内还会按
 * PI_TEAM_MAX_SPAWN_CONCURRENCY 并发 spawn）。前端取 8 的理由：
 *  1. 两份契约都成立（不依赖服务端版本）；
 *  2. 分块后每块回来就能合并回执 → 「已加 N/总数」可见，不必等一整批；
 *  3. 传输层失败只影响一块，其余块照常 spawn。
 * 一块 8 个 × 2 路并发，20~60 个成员仍是十几条并发请求，而不是一条条串。
 */
export const ADD_MEMBER_MAX_PER_REQUEST = 8;
/** 加成员分块间并发：spawn 很重（起会话 + 写工作目录），2 路足够。 */
export const ADD_MEMBER_MAX_CONCURRENCY = 2;
/** 加成员分块间的节流（毫秒）。 */
export const ADD_MEMBER_GAP_MS = 150;

type Translator = (key: string, params?: TranslationParams) => string;

/** 建议行稳定 key（同票同派活同代际唯一）。
 *
 * 代际（expectedUpdatedAt）纳入 key：改派建议的 expects 随票面 updatedAt 变化——同一
 * 派活被重新分配后 assignmentId/expectedUpdatedAt 都变。以前只拼 `kind:ticketId:assignmentId`，
 * 旧代际的失败/冲突文案会挂到新建议行上；纳入 generation 后，旧结果天然落到别的 key，
 * 配合 refresh 后的 pruneRowResults 一起清掉。
 */
export function suggestionRowKey(s: DispatchSuggestion): string {
  return `${s.kind}:${s.ticketId}:${s.assignmentId ?? ""}:${s.expectedUpdatedAt ?? ""}`;
}

/**
 * clientRequestId 生成。
 *
 * 为什么不能裸调 `crypto.randomUUID()`：它只在安全上下文（https / localhost）存在。
 * 从局域网 `http://192.168.x.x:30141` 打开工作台时它是 undefined，原实现会在
 * execute 的第一行就抛 TypeError——而且发生在 try 之外，于是变成未捕获的 Promise
 * rejection：按钮点下去毫无反应、也没有任何提示。这里做兜底（仍是唯一 id，亦满足
 * 后端 128 字符上限与 sidecar 幂等口径）。
 */
export function newClientRequestId(
  source: (() => string) | undefined = globalThis.crypto?.randomUUID?.bind(globalThis.crypto),
): string {
  if (typeof source === "function") {
    try {
      const id = source();
      if (typeof id === "string" && id) return id;
    } catch {
      // 落到下面的兜底，绝不把异常抛给调用方（点击必须始终有结果）。
    }
  }
  return `req-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

/** 名字拆分结果：有效名（去重后）、重复名、非法名（原样回显给用户）。 */
export interface ParsedMemberNames {
  names: string[];
  duplicates: string[];
  invalid: string[];
}

/**
 * 一次解析多个成员名（逗号/顿号/分号/空白/换行任意分隔）。
 *
 * 为什么需要：后端 POST members 单请求接受 1..8 个成员，而面板以前只有一个名字输入框
 * ——20 个成员就是 20 次输入 + 20 次往返。批量输入是「多派成员」的第一道闸。
 * 去重按小写（与 route 内 `name.toLowerCase()` 口径一致：重复名会被后端静默丢弃，
 * 前端不去重就会出现「提交 3 个、只回执 2 条」的错位）。
 */
export function parseMemberNames(raw: string): ParsedMemberNames {
  const seen = new Set<string>();
  const names: string[] = [];
  const duplicates: string[] = [];
  const invalid: string[] = [];
  for (const token of raw.split(/[\s,，、;；]+/)) {
    const name = token.trim();
    if (!name) continue;
    if (!MEMBER_NAME_PATTERN.test(name)) {
      if (!invalid.includes(name)) invalid.push(name);
      continue;
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      if (!duplicates.includes(name)) duplicates.push(name);
      continue;
    }
    seen.add(key);
    names.push(name);
  }
  return { names, duplicates, invalid };
}

/** 按后端单请求上限切块（空数组 → 空块列表，不构造空请求）。 */
export function chunkMemberNames(
  names: readonly string[],
  size: number = ADD_MEMBER_MAX_PER_REQUEST,
): string[][] {
  const limit = Math.max(1, Math.floor(size) || 1);
  const chunks: string[][] = [];
  for (let index = 0; index < names.length; index += limit) {
    chunks.push(names.slice(index, index + limit));
  }
  return chunks;
}

/** 有上限的并发执行结果：worker 抛错的条目按索引如实带回，不吞、不中断其余。 */
export interface ConcurrencyOutcome {
  failures: { index: number; error: unknown }[];
}

/**
 * 有界并发 + 起点节流。
 *
 * 三条硬要求（都是这把闸存在的原因）：
 *  1. `Promise.all` 直接扇出一整批请求会同时炸后端，需要上限；
 *  2. 单条失败不能中断其余（`Promise.all` 一旦 reject，别的成功结果就再也拿不到）；
 *     所以单条异常在这里被收进 failures，其余条目照常跑完；
 *  3. 起点要错开（gapMs），否则上限只限制了 in-flight 数，却仍是同一毫秒的 burst。
 *
 * worker 自己负责把「业务失败」写进界面状态；这里只兜「worker 自身抛错」。
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
  options: { gapMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<ConcurrencyOutcome> {
  const failures: { index: number; error: unknown }[] = [];
  if (items.length === 0) return { failures };
  const lanes = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  const gapMs = Math.max(0, options.gapMs ?? 0);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let cursor = 0;
  const run = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      if (gapMs > 0 && index > 0) await sleep(gapMs);
      try {
        await worker(items[index], index);
      } catch (failure) {
        // 单条异常收进 failures：绝不因一条失败中断其余（下面的 sorted 保证顺序可读）。
        failures.push({ index, error: failure });
      }
    }
  };
  await Promise.all(Array.from({ length: lanes }, run));
  failures.sort((left, right) => left.index - right.index);
  return { failures };
}

/** 逐成员回执（POST members 的 results 条目）。 */
export interface MemberReceipt {
  name: string;
  status: string;
  agentId?: string;
  sessionId?: string;
  code?: string;
  reason?: string;
  warning?: string;
}

/** A forged, duplicate or foreign receipt cannot prove a worker started. */
export function parseAddMemberReceipts(
  team: string, requested: readonly string[], payload: unknown, expectedIdentity?: AssignmentIdentity,
): { results: MemberReceipt[]; missing: string[]; stopped: boolean; knownOmitted: boolean } | null {
  if (!payload || typeof payload !== "object") return null;
  const data = payload as { team?: unknown; action?: unknown; results?: unknown; code?: unknown; error?: unknown; identity?: unknown };
  if (data.team !== team || data.action !== "add" || !Array.isArray(data.results)) return null;
  if (expectedIdentity && (!validAssignmentIdentity(data.identity) ||
    data.identity.incarnationId !== expectedIdentity.incarnationId || data.identity.leadSessionId !== expectedIdentity.leadSessionId)) return null;
  const names = new Set(requested), seen = new Set<string>();
  const results: MemberReceipt[] = [];
  for (const raw of data.results) {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as MemberReceipt;
    if (!names.has(item.name) || seen.has(item.name) ||
      !["spawned", "respawned", "failed", "uncertain"].includes(item.status) ||
      ((item.status === "spawned" || item.status === "respawned") &&
        (typeof item.agentId !== "string" || !item.agentId.trim() || typeof item.sessionId !== "string" || !item.sessionId.trim())) ||
      (item.reason !== undefined && typeof item.reason !== "string") ||
      (item.warning !== undefined && typeof item.warning !== "string")) return null;
    seen.add(item.name);
    results.push({ name: item.name, status: item.status,
      ...(item.reason ? { reason: item.reason } : {}), ...(item.warning ? { warning: item.warning } : {}),
      ...(item.code === "team_scope_changed" ? { code: item.code } : {}) });
  }
  if (data.code === "team_runtime_blocked" && results.length !== 0) return null;
  const knownOmitted = data.code === "team_runtime_blocked" || data.code === "team_scope_changed" || data.code === "roster_snapshot_unavailable" ||
    (typeof data.error === "string" && data.error.startsWith("LIMIT_EXCEEDED: global worker limit"));
  return { results, missing: requested.filter(name => !seen.has(name)), knownOmitted,
    stopped: knownOmitted || results.some(row => row.code === "team_scope_changed" || row.status === "uncertain") };
}

/**
 * 回执合并（按名字后者覆盖前者）。
 * 批量加成员是分块并发的：每块回来都只带自己那几个成员，必须累积而不是整批替换，
 * 否则后到的块会把先到块的回执冲掉，用户只能看到最后一小撮结果。
 */
export function mergeMemberReceipts(
  prev: readonly MemberReceipt[],
  next: readonly MemberReceipt[],
): MemberReceipt[] {
  const byName = new Map<string, MemberReceipt>();
  for (const receipt of prev) byName.set(receipt.name, receipt);
  for (const receipt of next) byName.set(receipt.name, receipt);
  return [...byName.values()];
}

/** 只接受最新一次 refresh 响应的请求闸：并发/乱序时旧响应一律丢弃。 */
export interface RequestGate {
  /** 开始一次请求，返回自增序号。 */
  begin(): number;
  /** 该序号是否仍是最新一次（旧响应返回 false）。 */
  isLatest(id: number): boolean;
}

/** 建一个自增请求闸（组件用 ref 持有单例）。 */
export function createRequestGate(): RequestGate {
  let latest = 0;
  return {
    begin(): number {
      latest += 1;
      return latest;
    },
    isLatest(id: number): boolean {
      return id === latest;
    },
  };
}

export function exactAssignmentTarget(targets: AssignmentTarget[] | undefined, name: string): AssignmentTarget | null {
  const matches=(targets??[]).filter(target=>target?.name===name);
  if(matches.length!==1 || !validAssignmentTarget(matches[0]) ||
      targets?.filter(target=>target?.memberId===matches[0].memberId).length!==1)return null;
  return matches[0];
}
export function assignmentEchoMatches(payload: unknown, team: string, action: string, body: Record<string,unknown>): boolean {
  if(!payload || typeof payload!=="object" || !validAssignmentIdentity(body.identity) || !validAssignmentTarget(body.target))return false;
  const receipt=payload as Record<string,unknown>;
  const identity=body.identity,target=body.target;
  const rIdentity=receipt.identity as AssignmentIdentity|undefined,rTarget=receipt.target as AssignmentTarget|undefined;
  return receipt.team===team && receipt.action===action && receipt.clientRequestId===body.clientRequestId &&
    receipt.ticketId===body.ticketId && rIdentity?.incarnationId===identity.incarnationId && rIdentity?.leadSessionId===identity.leadSessionId &&
    rTarget?.name===target.name && rTarget?.memberId===target.memberId && rTarget?.expectedSessionId===target.expectedSessionId;
}
export function assignmentReceiptMatches(payload: unknown, team: string, action: string, body: Record<string,unknown>): boolean {
  if(!assignmentEchoMatches(payload,team,action,body))return false;
  const receipt=payload as Record<string,unknown>;
  const target=body.target as AssignmentTarget;
  const assignment=receipt.assignment as {assignee?:string;id?:string;status?:string;updatedAt?:number}|undefined;
  const delivery=receipt.delivery as {to?:string;outcome?:string;skipped?:string}|undefined;
  return receipt.ok===true && receipt.error===undefined && assignment?.assignee===target.name &&
    typeof assignment.id==="string" && !!assignment.id.trim() &&
    ["pending","running","ended"].includes(assignment.status??"") &&
    typeof assignment.updatedAt==="number" && Number.isFinite(assignment.updatedAt) && delivery?.to===target.name &&
    (delivery.skipped==="already-delivered" && delivery.outcome===undefined ||
      delivery.skipped===undefined && ["buffered","woken","injected","revived","failed"].includes(delivery.outcome??""));
}
export function assignmentConflictMatches(payload: unknown, team:string, action:string, body:Record<string,unknown>):boolean {
  return assignmentEchoMatches(payload,team,action,body) &&
    (payload as {ok?:unknown}).ok===false && (payload as {code?:unknown}).code==="team_scope_changed" &&
    (payload as {assignment?:unknown}).assignment===undefined && (payload as {delivery?:unknown}).delivery===undefined;
}
function proposalSignature(s:DispatchSuggestion):string {
  return JSON.stringify([s.kind,s.ticketId,s.assignmentId??null,s.expectedUpdatedAt??null,s.fromMember??null,s.toMember??null,s.reason]);
}
function confirmationSignature(s:DispatchSuggestion,target:AssignmentTarget):string {
  return JSON.stringify([proposalSignature(s),target.name,target.memberId,target.expectedSessionId]);
}

/** POST /assignments 请求体（v5 §一.2）：改派必带 assignmentId+expectedUpdatedAt；
 *  add-member 不走此端点（走 POST members），返回 null 表示不该发这个请求。 */
export function dispatchBody(
  s: DispatchSuggestion,
  toMember: string,
  clientRequestId: string,
): Record<string, unknown> | null {
  if (!toMember) return null;
  if (s.kind === "reassign") {
    if (!s.assignmentId || !s.expectedUpdatedAt) return null;
    return {
      clientRequestId,
      ticketId: s.ticketId,
      assignmentId: s.assignmentId,
      toMember,
      expectedUpdatedAt: s.expectedUpdatedAt,
    };
  }
  if (s.kind === "assign") {
    return { clientRequestId, ticketId: s.ticketId, toMember };
  }
  return null;
}

/** 改派候选：只列 state==="idle" 的成员（v5 定稿——pending 不作接收者、orphan 永不进候选）。 */
export function idleCandidateNames(workload: WorkloadResponse | null): string[] {
  return (workload?.members ?? []).filter((member) => member.state === "idle").map((member) => member.name);
}

/** delivery.outcome → 如实文案（v5 §一.2 文案契约）。枚举外的未知值兜底显示原文：
 *  宁多给出口，不把未知名宣称成任何一种成功。 */
export function outcomeText(outcome: string, error: string | undefined, t: Translator): string {
  switch (outcome) {
    case "injected":
      return t("teams.dispatch.outcome.injected");
    case "woken":
      return t("teams.dispatch.outcome.woken");
    case "revived":
      return t("teams.dispatch.outcome.revived");
    case "buffered":
      return t("teams.dispatch.outcome.buffered");
    case "failed":
      return t("teams.dispatch.outcome.failed", { error: error ?? "" });
    default:
      return outcome;
  }
}

export type RowResult =
  | { phase: "delivered"; text: string }
  | { phase: "skipped"; text: string }
  | { phase: "conflict"; text: string }
  | { phase: "uncertain"; text: string }
  | { phase: "failed"; text: string; clientRequestId: string; body: Record<string, unknown> };

/**
 * 刷新成功后按当前建议集合修剪行结果：建议消失或代际变化（assignmentId / expectedUpdatedAt
 * 改变 → key 变）的旧结果一并清掉，避免把上一代际的失败/冲突文案挂到新建议上。
 * 无变化时返回原对象，避免无谓重渲染。
 */
export function pruneRowResults(
  prev: Record<string, RowResult>,
  suggestions: DispatchSuggestion[],
): Record<string, RowResult> {
  const live = new Set(suggestions.map(suggestionRowKey));
  let changed = false;
  const next: Record<string, RowResult> = {};
  for (const [key, value] of Object.entries(prev)) {
    if (live.has(key) || value.phase==="uncertain") next[key] = value;
    else changed = true;
  }
  return changed ? next : prev;
}

/** 行内节点的焦点槽位（批量操作后别把焦点丢到 body）。 */
interface RowNodes {
  execute?: HTMLElement | null;
  confirm?: HTMLElement | null;
  result?: HTMLElement | null;
}

type FocusTarget = "execute" | "confirm" | "result";

export function DispatchPanel({
  team,
  snapshotStamp,
  ticketSubjects,
  addIdentity,
  assignmentTargets,
  memberStartMount,
  memberStartScope,
  rosterNames,
  onRefreshRoster,
}: {
  team: string | null;
  /** null/undefined = workbench cannot prove identity; no write fallback. */
  addIdentity?: AssignmentIdentity | null;
  assignmentTargets?: AssignmentTarget[];
  /** Mounted by the live Members workspace. Undefined only for standalone legacy callers. */
  memberStartMount?: HTMLElement | null;
  memberStartScope?: TeamRuntimeScope | null;
  rosterNames?: readonly string[];
  onRefreshRoster?: () => void;
  /** workbench 快照的 generatedAt：快照更新即随节奏重拉建议（无独立定时器）。 */
  snapshotStamp?: string | null;
  /** ticketId → subject（来自既有快照，纯展示用；缺票回退显示 ticketId）。 */
  ticketSubjects?: Record<string, string>;
}) {
  const { t } = useI18n();
  const [workload, setWorkload] = useState<WorkloadResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [batchConfirming, setBatchConfirming] = useState(false);
  const [selectedTo, setSelectedTo] = useState<Record<string, string>>({});
  // 逐行在途集合（不是单个 key）：多行并发时互相不能覆盖。
  const [pendingRows, setPendingRows] = useState<string[]>([]);
  const [evidence,setEvidence] = useState<AssignmentEvidence[]|null>(null);
  const [evidenceWriteUnavailable,setEvidenceWriteUnavailable]=useState(false);
  const confirmationRef = useRef<{ rowKey:string; scope:string; signature:string }|null>(null);
  const batchConfirmationRef = useRef<string|null>(null);
  // 共用加成员表单（主动入口或 add-member 建议行内展开）：名字支持一次多个（逗号/空格/换行分隔）。
  const [addNames, setAddNames] = useState("");
  const [directStart, setDirectStart] = useState(false);
  const [startEvidenceState, setStartEvidenceState] = useState<{ scope: string; names: string[] | null } | null>(null);
  const startOpener = useRef<HTMLButtonElement>(null);
  const startInput = useRef<HTMLTextAreaElement>(null);
  const startReview = useRef<{revision:number;epoch:number}|null>(null);
  const runtimeEntry = useTeamRuntimeControlEntry(memberStartScope ? teamRuntimeControlKey(memberStartScope) : null);
  const runtimeGated = memberStartScope !== undefined;
  const runtimeReady = !runtimeGated || runtimeCanStartMembers(runtimeEntry);
  const startRecovery = useMemberStartRecovery(team, addIdentity, runtimeGated && Boolean(memberStartScope), runtimeReady);
  const checkStartRecovery = startRecovery.check;
  const pendingReconciliationNames = startRecovery.pendingNames;
  const rosterRef = useRef(rosterNames);
  rosterRef.current = rosterNames;
  const [addAgentType, setAddAgentType] = useState("");
  const [addModel, setAddModel] = useState("");
  const [membersPending, setMembersPending] = useState(false);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [memberReceipts, setMemberReceipts] = useState<MemberReceipt[] | null>(null);
  const [membersProgress, setMembersProgress] = useState<{ done: number; total: number } | null>(null);
  // 焦点托管：展开确认区 / 回执落地时，把焦点放到对应节点（绝不丢到 body）。
  const [focusRequest, setFocusRequest] = useState<{ key: string; target: FocusTarget; nonce: number } | null>(null);
  const rowNodesRef = useRef(new Map<string, RowNodes>());
  const pendingRowsRef = useRef<Set<string>>(new Set());
  const membersPendingRef = useRef(false);
  const aliveRef = useRef(true);
  const recommendationEpoch = useRef(0);
  const scope = evidenceScope(team,addIdentity);
  const startEvidence = startEvidenceState?.scope === scope ? startEvidenceState.names : null;
  useEffect(() => {
    const refresh = () => setStartEvidenceState(scope ? { scope, names: readMemberStartEvidence(scope) } : null);
    refresh();
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  },[scope]);
  const addScope = JSON.stringify([team, addIdentity?.incarnationId ?? null, addIdentity?.leadSessionId ?? null, addIdentity === null]);
  const targetSignature=JSON.stringify(assignmentTargets??[]);
  const targetsRef=useRef(targetSignature);
  targetsRef.current=targetSignature;
  const suggestionsRef=useRef<DispatchSuggestion[]>([]);
  suggestionsRef.current=workload?.suggestions??[];
  const idleNamesRef=useRef<string[]>([]);
  idleNamesRef.current=idleCandidateNames(workload);
  const workloadErrorRef=useRef(loadError);
  workloadErrorRef.current=loadError;
  useEffect(()=>{
    const reload=()=>setEvidence(readAssignmentEvidence());
    reload();
    const unsubscribe=subscribeAssignmentEvidence(reload);
    const onStorage=(event:StorageEvent)=>{if(event.key===ASSIGNMENT_EVIDENCE_KEY||event.key===null)reload();};
    window.addEventListener("storage",onStorage);
    return ()=>{unsubscribe();window.removeEventListener("storage",onStorage);};
  },[]);
  const addScopeRef = useRef(addScope);
  const addGeneration = useRef(0);
  if (addScopeRef.current !== addScope) {
    addScopeRef.current = addScope;
    addGeneration.current++;
  }
  const invalidateAdd = useCallback(() => { addGeneration.current++; }, []);
  useLayoutEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; invalidateAdd(); };
  }, [invalidateAdd]);
  // 自增请求闸：快照节奏 + 手动刷新可能并发，只接受最新一次响应（先发后到的旧响应丢弃）。
  const gateRef = useRef<RequestGate | null>(null);
  if (gateRef.current === null) gateRef.current = createRequestGate();

  const setRowNodes = useCallback((key: string, slot: keyof RowNodes, node: HTMLElement | null) => {
    const current = rowNodesRef.current.get(key) ?? {};
    current[slot] = node;
    rowNodesRef.current.set(key, current);
  }, []);

  useEffect(() => {
    if (!focusRequest) return;
    const node = rowNodesRef.current.get(focusRequest.key)?.[focusRequest.target];
    // 目标不存在（行已被刷新移除）就保持焦点原地：宁可不动，也不把焦点丢到 body。
    if (node && typeof node.focus === "function") node.focus({ preventScroll: true });
    setFocusRequest(null);
  }, [focusRequest]);

  // 切团队必须清空上一支团队的建议与行状态：建议里的 ticketId 是**该团队**的票 id，
  // 带着旧快照去点「确认」会把 A 队的建议投到 B 队（票 id 撞车就是真的错误派活）。
  useLayoutEffect(() => {
    recommendationEpoch.current++;
    setWorkload(null);
    // Do not clear the durable journal: old in-flight/unknown receipts
    // remain bound to their original incarnation and ticket.
    confirmationRef.current=null;
    batchConfirmationRef.current=null;
    setPendingRows([]);
    pendingRowsRef.current.clear();
    setConfirming(null);
    setBatchConfirming(false);
    setSelectedTo({});
    setMemberReceipts(null);
    setMembersError(null);
    setMembersProgress(null);
    setDirectStart(false);
    startReview.current=null;
    setAddNames("");
    setAddAgentType("");
    setAddModel("");
    rowNodesRef.current.clear();
    setMembersPending(false);
    membersPendingRef.current = false;
  }, [team, addScope]);

  useLayoutEffect(()=>{
    confirmationRef.current=null;
    batchConfirmationRef.current=null;
    setConfirming(null);
    setBatchConfirming(false);
  },[targetSignature]);

  const refresh = useCallback(async () => {
    if (!team) {
      setWorkload(null);
      setLoadError(null);
      return false;
    }
    const gate = gateRef.current;
    if (!gate) return false;
    const requestId = gate.begin();
    const generation=addGeneration.current;
    const current = () => aliveRef.current && addScopeRef.current === addScope && addGeneration.current===generation && gate.isLatest(requestId);
    setLoading(true);
    try {
      const response = await fetch(`/api/teams/${encodeURIComponent(team)}/workload`, { cache: "no-store" });
      if (!current()) return false;
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        if (!current()) return false;
        if (failure?.code === "workload_snapshot_unavailable") {
          // Explicit loss of assignment evidence invalidates all old candidates;
          // do not start the unsent portion of an already-confirmed batch either.
          recommendationEpoch.current++;
          setWorkload(null);
          confirmationRef.current=null;
          batchConfirmationRef.current=null;
          setConfirming(null);
          setBatchConfirming(false);
          setSelectedTo({});
          setLoadError(t("teams.dispatch.incompleteSnapshot"));
          return false;
        }
        throw new Error(`HTTP ${response.status}`);
      }
      const data:unknown = await response.json();
      if (!current()) return false;
      if(!validWorkload(data))throw new Error(t("teams.dispatch.incompleteSnapshot"));
      setWorkload(data);
      setLoadError(null);
      return true;
    } catch (error) {
      // 只降级本面板：原画布（泳道/编队带/统计头）不消费本面板任何状态。
      // 关键：**不清空 workload**。快照节奏下每 2s 一拉，一次瞬时失败若把建议列表
      // 连同在途行的回执一起抹掉，用户会以为「建议消失了 / 派发丢了」，而且空态文案
      // 「当前没有调度建议」会撒谎（其实是加载失败）。保留上一份成功快照 + 错误条。
      if (!current()) return false;
      setLoadError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      if (current()) setLoading(false);
    }
  }, [team, t, addScope]);

  useEffect(() => {
    void refresh();
  }, [refresh, snapshotStamp]);

  /** The captured confirmation and a durable pending lock must both match
   * before the HTTP effect. Completion writes evidence even if the panel has
   * unmounted or A→B→A navigation has invalidated its React callbacks. */
  const executeOne = useCallback(async (
    suggestion: DispatchSuggestion, target: AssignmentTarget, reviewedSignature:string,
  ): Promise<void> => {
    const rowKey=suggestionRowKey(suggestion);
    if(!team || !scope || !validAssignmentIdentity(addIdentity) || addScopeRef.current!==addScope ||
      targetsRef.current!==targetSignature || !aliveRef.current || workloadErrorRef.current) return;
    const currentSuggestion=suggestionsRef.current.find(s=>suggestionRowKey(s)===rowKey);
    const currentTarget=exactAssignmentTarget(assignmentTargets,target.name);
    if(!currentSuggestion || !currentTarget || !idleNamesRef.current.includes(target.name) || evidenceWriteUnavailable || confirmationSignature(currentSuggestion,currentTarget)!==reviewedSignature ||
      confirmationSignature(suggestion,target)!==reviewedSignature) return;
    if(pendingRowsRef.current.has(rowKey))return;
    const body=dispatchBody(suggestion,target.name,newClientRequestId());
    if(!body || suggestion.kind==="add-member")return;
    body.identity=addIdentity;
    body.target=target;
    const record:AssignmentEvidence={team,identity:{...addIdentity},ticketId:suggestion.ticketId,rowKey,
      clientRequestId:body.clientRequestId as string,action:suggestion.kind,target:{...target},phase:"pending"};
    if(!beginAssignmentEvidence(record)){
      const records=readAssignmentEvidence();
      setEvidence(records);
      if(!records || !blockingEvidence(records,scope,suggestion.ticketId,rowKey))setEvidenceWriteUnavailable(true);
      setConfirming(null);
      return;
    }
    const generation=addGeneration.current;
    const current=()=>aliveRef.current && addScopeRef.current===addScope && addGeneration.current===generation;
    pendingRowsRef.current.add(rowKey);
    setPendingRows(prev=>prev.includes(rowKey)?prev:[...prev,rowKey]);
    setConfirming(value=>value===rowKey?null:value);
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),30000);
    try {
      const response=await fetch(`/api/teams/${encodeURIComponent(team)}/assignments`,{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:controller.signal,
      });
      const payload=await response.json().catch(()=>null);
      if(response.status===409 && assignmentConflictMatches(payload,team,suggestion.kind,body)){
        finishAssignmentEvidence(record,"conflict");
      } else if(response.ok && assignmentReceiptMatches(payload,team,suggestion.kind,body)){
        const delivery=payload.delivery as {outcome?:string;skipped?:string};
        const receipt:AssignmentReceiptEvidence={assignmentId:payload.assignment.id,status:payload.assignment.status,updatedAt:payload.assignment.updatedAt};
        if(delivery.skipped==="already-delivered")finishAssignmentEvidence(record,"skipped",undefined,undefined,receipt);
        else if(delivery.outcome==="failed")finishAssignmentEvidence(record,"uncertain");
        else finishAssignmentEvidence(record,"delivered",delivery.outcome as AssignmentOutcome,undefined,receipt);
      } else {
        // Wrong/missing echo, ambiguous network/protocol response, or a
        // generic 409 can never permit a refresh/retry as a definite conflict.
        finishAssignmentEvidence(record,"uncertain");
      }
    } catch {
      finishAssignmentEvidence(record,"uncertain");
    } finally {
      clearTimeout(timeout);
      if(current()){
        pendingRowsRef.current.delete(rowKey);
        setPendingRows(prev=>prev.filter(key=>key!==rowKey));
        setFocusRequest({key:rowKey,target:"result",nonce:Date.now()});
      }
    }
  },[team,scope,addIdentity,addScope,targetSignature,assignmentTargets,evidenceWriteUnavailable]);

  const execute=useCallback(async(suggestion:DispatchSuggestion,toMember:string)=>{
    const target=exactAssignmentTarget(assignmentTargets,toMember);
    const reviewed=confirmationRef.current;
    if(!scope || !target || !reviewed || reviewed.scope!==scope || reviewed.rowKey!==suggestionRowKey(suggestion) ||
      reviewed.signature!==confirmationSignature(suggestion,target)) {
      confirmationRef.current=null;setConfirming(null);return;
    }
    confirmationRef.current=null;
    await executeOne(suggestion,target,reviewed.signature);
  },[assignmentTargets,scope,executeOne]);

  // 引用身份稳定：workload 每次 2s 刷新都是新对象，但 suggestions 缺省时的 `[]` 不能
  // 每次渲染都换一个新数组，否则下游 useMemo/子组件全部失效（lint exhaustive-deps 报警）。
  const suggestions = useMemo(() => workload?.suggestions ?? [], [workload]);

  const scopedEvidence=useMemo(()=>evidence?.filter(record=>evidenceScope(record.team,record.identity)===scope)??[],[evidence,scope]);
  const resultFor=(suggestion:DispatchSuggestion)=>scope && evidence
    ? blockingEvidence(evidence,scope,suggestion.ticketId,suggestionRowKey(suggestion)) : undefined;

  const batchTargets=useMemo(()=>suggestions.flatMap(suggestion=>{
    if(suggestion.kind==="add-member" || !scope || !evidence || loadError || evidenceWriteUnavailable)return [];
    const rowKey=suggestionRowKey(suggestion);
    const toMember=selectedTo[rowKey]??suggestion.toMember??"";
    const target=exactAssignmentTarget(assignmentTargets,toMember);
    if(!target || !idleCandidateNames(workload).includes(toMember) || blockingEvidence(evidence,scope,suggestion.ticketId,rowKey) || pendingRows.includes(rowKey) ||
       !dispatchBody(suggestion,toMember,"probe"))return [];
    return [{suggestion,rowKey,target,signature:confirmationSignature(suggestion,target)}];
  }),[suggestions,selectedTo,evidence,scope,pendingRows,assignmentTargets,loadError,workload,evidenceWriteUnavailable]);
  const batchSignature=JSON.stringify(batchTargets.map(item=>[item.rowKey,item.signature]));
  useLayoutEffect(()=>{
    if(batchConfirming && batchConfirmationRef.current!==batchSignature){
      batchConfirmationRef.current=null;setBatchConfirming(false);
    }
    if(confirming && confirmationRef.current){
      const item=suggestions.find(s=>suggestionRowKey(s)===confirming);
      const target=item && exactAssignmentTarget(assignmentTargets,selectedTo[confirming]??item.toMember??"");
      if(!item || !target || !idleCandidateNames(workload).includes(target.name) || loadError ||
         evidence===null || evidenceWriteUnavailable || confirmationRef.current.signature!==confirmationSignature(item,target) ||
         confirmationRef.current.scope!==scope || (scope && evidence && blockingEvidence(evidence,scope,item.ticketId,confirming))){
        confirmationRef.current=null;setConfirming(null);
      }
    }
  },[batchConfirming,batchSignature,confirming,suggestions,assignmentTargets,selectedTo,scope,evidence,workload,loadError,evidenceWriteUnavailable]);

  const runBatch=useCallback(async()=>{
    if(!team || !scope || batchConfirmationRef.current!==batchSignature)return;
    batchConfirmationRef.current=null;
    const work=batchTargets;
    const epoch=recommendationEpoch.current;
    const generation=addGeneration.current;
    setBatchConfirming(false);
    await runWithConcurrency(work,DISPATCH_MAX_CONCURRENCY,async item=>{
      if(aliveRef.current && recommendationEpoch.current===epoch && addGeneration.current===generation &&
        addScopeRef.current===addScope)await executeOne(item.suggestion,item.target,item.signature);
    },{gapMs:DISPATCH_GAP_MS});
  },[batchTargets,batchSignature,executeOne,team,scope,addScope]);

  const refreshConflict=useCallback(async(record:AssignmentEvidence)=>{
    const generation=addGeneration.current;
    if(await refresh() && aliveRef.current && addGeneration.current===generation &&
       evidenceScope(record.team,record.identity)===scope)reviewAssignmentConflict(record);
  },[refresh,scope]);

  const submitMembers = useCallback(async () => {
    if (!team || !scope || !validAssignmentIdentity(addIdentity)) return;
    const reviewed = startReview.current;
    const runtimeCurrent = () => !runtimeGated || Boolean(memberStartScope && reviewed &&
      canStartTeamRuntimeMembers(memberStartScope, reviewed.revision, reviewed.epoch));
    if (!runtimeCurrent() || (runtimeGated && (!workload || workloadErrorRef.current))) return;
    const parsedNow = parseMemberNames(addNames);
    if (parsedNow.names.length === 0 || parsedNow.invalid.length) return;
    const locks=readMemberStartEvidence(scope);
    if (!locks || parsedNow.names.some(name=>locks.includes(name.toLowerCase()) || (directStart && rosterRef.current?.some(n=>n.toLowerCase()===name.toLowerCase())))) return;
    if(runtimeGated && workload && (
      (workload.quota.perTeamLimit>0 && workload.quota.rosterWorkers+parsedNow.names.length>workload.quota.perTeamLimit) ||
      (workload.quota.globalLimit>0 && workload.quota.globalWorkers+parsedNow.names.length>workload.quota.globalLimit))) return;
    if (membersPendingRef.current) return;
    const generation = addGeneration.current;
    const epoch = recommendationEpoch.current;
    const stillCurrent = () => aliveRef.current && addGeneration.current === generation && addScopeRef.current === addScope;
    if (!stillCurrent()) return;
    let stopped = false;
    membersPendingRef.current = true;
    setMembersPending(true);
    setMembersError(null);
    setMemberReceipts(null);
    const failedNow = new Set<string>();
    let done = 0;
    const role = addAgentType.trim(), model = addModel.trim();
    const merge = (rows: MemberReceipt[]) => {
      if (stillCurrent()) setMemberReceipts(prev => mergeMemberReceipts(prev ?? [], rows));
    };
    try {
      // Explicit start confirmation first performs a read-only scoped check.
      // A durable blocked marker from another browser must prevent its name
      // from crossing the mutation boundary. Unavailable evidence sends no POST.
      if (runtimeGated) {
        const recovery = await checkStartRecovery();
        if (!stillCurrent()) return;
        if (!recovery || !runtimeCurrent() || workloadErrorRef.current) {
          setMembersError(t("teams.memberStart.recovery.preflightUnavailable"));
          return;
        }
        const unresolved = pendingReconciliationNames();
        if (!unresolved) { setMembersError(t("teams.memberStart.reconcile.journalUnavailable")); return; }
        const held = new Set([...recovery.map(row => row.candidate.name.toLowerCase()), ...unresolved]);
        const blocked = parsedNow.names.filter(name => held.has(name.toLowerCase()));
        if (blocked.length) {
          setMembersError(t("teams.memberStart.blockedNames", { names: blocked.join(", ") }));
          return;
        }
      }
      setMembersProgress({ done: 0, total: parsedNow.names.length });
      const chunks = chunkMemberNames(parsedNow.names);
      await runWithConcurrency(chunks, ADD_MEMBER_MAX_CONCURRENCY, async (chunk) => {
        if (!stillCurrent()) return;
        try {
          if (stopped || recommendationEpoch.current !== epoch || !runtimeCurrent() || (runtimeGated && workloadErrorRef.current)) {
            merge(chunk.map(name => ({ name, status: "not_sent" })));
            return;
          }
          if (runtimeGated) {
            const unresolved = pendingReconciliationNames();
            if (!unresolved || chunk.some(name => unresolved.includes(name.toLowerCase()))) {
              stopped = true;
              merge(chunk.map(name => ({ name, status: "not_sent" })));
              return;
            }
          }
          if (directStart && chunk.some(name => rosterRef.current?.some(n => n.toLowerCase() === name.toLowerCase()))) {
            stopped = true;
            merge(chunk.map(name => ({ name, status: "not_sent" })));
            return;
          }
          if (!holdMemberStarts(scope,chunk)) {
            stopped=true;
            merge(chunk.map(name=>({name,status:"not_sent"})));
            if(stillCurrent())setMembersError(t("teams.memberStart.evidenceBlocked"));
            return;
          }
          if(stillCurrent())setStartEvidenceState({ scope, names: readMemberStartEvidence(scope) });
          const members = chunk.map(name => ({ name, ...(role ? { agentType: role } : {}), ...(model ? { model } : {}) }));
          const response = await fetch(`/api/teams/${encodeURIComponent(team)}/members`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "add", members, identity: addIdentity, ...(directStart ? {newOnly:true} : {}) }),
          });
          const payload = await response.json().catch(() => null);
          const parsedReceipt = parseAddMemberReceipts(team, chunk, payload, runtimeGated ? addIdentity : undefined);
          const receipt = directStart && parsedReceipt?.results.some(row=>row.status==="respawned") ? null : parsedReceipt;
          // Exact known receipt can clear its original scope even after unmount.
          // Unknown outcomes never clear the held names.
          if(receipt)confirmMemberStarts(scope,[
            ...receipt.results.filter(row=>row.status!=="uncertain").map(row=>row.name),
            ...(receipt.knownOmitted ? receipt.missing : []),
          ]);
          if (!stillCurrent()) return;
          setStartEvidenceState({ scope, names: readMemberStartEvidence(scope) });
          if (!receipt) {
            stopped = true;
            merge(chunk.map(name => ({ name, status: "uncertain" })));
            setMembersError(t("teams.dispatch.member.verifyReceipt"));
            return;
          }
          merge(receipt.results);
          if (receipt.stopped || receipt.missing.length) stopped = true;
          if (receipt.missing.length) {
            merge(receipt.missing.map(name => ({ name, status: receipt.knownOmitted ? "not_sent" : "uncertain" })));
          }
          if (receipt.missing.length || receipt.stopped || !response.ok) setMembersError(
            typeof payload.error === "string" ? payload.error : t("teams.dispatch.member.verifyReceipt"));
          for (const row of receipt.results) {
            if (row.status === "failed" && row.code !== "team_scope_changed") failedNow.add(row.name);
          }
        } catch {
          if (!stillCurrent()) return;
          stopped = true;
          merge(chunk.map(name => ({ name, status: "uncertain" })));
          setMembersError(t("teams.dispatch.member.verifyReceipt"));
        } finally {
          done += chunk.length;
          if (stillCurrent()) setMembersProgress({ done, total: parsedNow.names.length });
        }
      }, { gapMs: ADD_MEMBER_GAP_MS });
      // Do not refill unknown or unsent names as if proven failed. A new batch
      // needs a fresh explicit review, especially after an ambiguous start.
      if (stillCurrent()) {
        setAddNames(stopped ? "" : [...failedNow].join(", "));
        setMembersProgress(null);
      }
    } finally {
      if (stillCurrent()) { membersPendingRef.current = false; setMembersPending(false); }
    }
  }, [addAgentType, addIdentity, addModel, addNames, addScope, team, t, scope, runtimeGated, memberStartScope, workload, directStart, checkStartRecovery, pendingReconciliationNames]);

  const candidates = idleCandidateNames(workload).filter(name=>!!scope && !!evidence && !!exactAssignmentTarget(assignmentTargets,name));
  const parsedNames = useMemo(() => parseMemberNames(addNames), [addNames]);
  const nameInvalid = parsedNames.invalid.length > 0;
  // 剩余可加名额（per-team 与全局取小）：只做展示与 data 标记，判定仍以后端为准。
  const quotaRemaining = workload
    ? Math.max(0, Math.min(
      workload.quota.perTeamLimit <= 0 ? Infinity : workload.quota.perTeamLimit - workload.quota.rosterWorkers,
      workload.quota.globalLimit <= 0 ? Infinity : workload.quota.globalLimit - workload.quota.globalWorkers,
    ))
    : null;
  const dependencyBlocks = !loadError ? workload?.dependencyBlocks ?? [] : [];
  const memberListBusy = membersPending || startRecovery.status === "loading" || startRecovery.reconciliationBusy;
  const anyPending = scopedEvidence.some(record=>record.phase==="pending"&&isEvidenceRunning(record));

  const readyToOpen = Boolean(validAssignmentIdentity(addIdentity) && runtimeReady && startEvidence!==null
    && (!runtimeGated || (startRecovery.available && workload && !loadError && quotaRemaining!==0)));
  const reviewed = startReview.current;
  const canStartReviewed = readyToOpen && (!runtimeGated || (reviewed && runtimeEntry?.view?.revision===reviewed.revision
    && runtimeEntry.view.epoch===reviewed.epoch));
  const blockedNames = parsedNames.names.filter(name=>startEvidence?.includes(name.toLowerCase()) || startRecovery.rows.some(row=>row.candidate.name.toLowerCase()===name.toLowerCase()) || startRecovery.journal?.some(entry=>entry.phase!=="reconciled"&&entry.request.target.name.toLowerCase()===name.toLowerCase()) || (directStart && rosterNames?.some(n=>n.toLowerCase()===name.toLowerCase())));
  const quotaExceeded = runtimeGated && quotaRemaining!==null && parsedNames.names.length>quotaRemaining;
  const captureReview = () => {
    if(runtimeGated && (!startRecovery.available || !memberStartScope || !runtimeEntry?.view || !runtimeCanStartMembers(runtimeEntry)
      || !canStartTeamRuntimeMembers(memberStartScope,runtimeEntry.view.revision,runtimeEntry.view.epoch)))return false;
    startReview.current=runtimeEntry?.view ? {revision:runtimeEntry.view.revision,epoch:runtimeEntry.view.epoch} : null;
    return true;
  };
  const closeAddForm = () => {
    if(membersPending)return;
    const key=confirming;
    setDirectStart(false);setConfirming(null);startReview.current=null;
    setAddNames("");setAddAgentType("");setAddModel("");
    if(directStart)startOpener.current?.focus({preventScroll:true});
    else if(key)setFocusRequest({key,target:"execute",nonce:Date.now()});
  };
  useEffect(()=>{
    if(directStart || confirming?.startsWith("add-member:"))startInput.current?.focus({preventScroll:true});
  },[directStart,confirming]);
  const renderAddForm = () => (
                      <div className="agent-teams-dispatch-confirm agent-teams-dispatch-member-form" role="group" aria-label={t(runtimeGated ? "teams.memberStart.title" : "teams.dispatch.addMember")} onKeyDown={event=>{
                          if(event.key==="Escape" && !membersPending){event.stopPropagation();event.preventDefault();closeAddForm();}
                        }}>
                        <span className="agent-teams-dispatch-confirm-note">{t("teams.memberStart.explain")}</span>
                        {workload && (
                          <span
                            className="agent-teams-dispatch-quota"
                            data-quota-remaining={quotaRemaining !== null && Number.isFinite(quotaRemaining) ? quotaRemaining : undefined}
                          >
                            {t("teams.dispatch.quota", {
                              roster: workload.quota.rosterWorkers,
                              perTeam: workload.quota.perTeamLimit,
                              global: workload.quota.globalWorkers,
                              globalLimit: workload.quota.globalLimit,
                            })}
                          </span>
                        )}
                        <label className="agent-teams-dispatch-field">
                          <span>{t("teams.dispatch.memberName")}</span>
                          {/* 一次可填多个名字（逗号/空格/换行分隔）：后端单请求支持 1..8 个，
                              超出自动分块并发——20 个成员不再需要 20 次输入 + 20 次往返。 */}
                          <textarea
                            className="agent-teams-dispatch-input"
                            ref={startInput}
                            data-testid="agent-teams-dispatch-member-names"
                            rows={2}
                            style={{ minWidth: 0, resize: "vertical", fontFamily: "var(--font-mono)" }}
                            value={addNames}
                            disabled={memberListBusy}
                            onChange={(event) => setAddNames(event.target.value)}
                            placeholder="worker-two, worker-three"
                          />
                        </label>
                        {nameInvalid && (
                          <span className="agent-teams-dispatch-field-error">
                            {t("teams.dispatch.memberNameInvalid")}: {parsedNames.invalid.join(", ")}
                          </span>
                        )}
                        {parsedNames.duplicates.length > 0 && (
                          <span className="agent-teams-dispatch-confirm-note" data-duplicate-names={parsedNames.duplicates.join(",")}>
                            ×{parsedNames.duplicates.length}
                          </span>
                        )}
                        <label className="agent-teams-dispatch-field">
                          <span>{t("teams.dispatch.memberRole")}</span>
                          <input
                            className="agent-teams-dispatch-input"
                            value={addAgentType}
                            disabled={memberListBusy}
                            onChange={(event) => setAddAgentType(event.target.value)}
                            placeholder="member"
                          />
                        </label>
                        <label className="agent-teams-dispatch-field">
                          <span>{t("teams.dispatch.memberModel")}</span>
                          <input
                            className="agent-teams-dispatch-input"
                            value={addModel}
                            disabled={memberListBusy}
                            onChange={(event) => setAddModel(event.target.value)}
                          />
                        </label>
                        <button
                          type="button"
                          className="agent-teams-dispatch-execute"
                          disabled={memberListBusy || !canStartReviewed || parsedNames.names.length === 0 || nameInvalid || blockedNames.length>0 || quotaExceeded}
                          data-batch-size={parsedNames.names.length || undefined}
                          onClick={() => void submitMembers()}
                        >
                          {memberListBusy ? t("teams.dispatch.inFlight") : t("teams.memberStart.submit")}
                          {parsedNames.names.length > 1 ? <span aria-hidden="true"> ×{parsedNames.names.length}</span> : null}
                        </button>
                        <button
                          type="button"
                          className="agent-teams-dispatch-inline"
                          disabled={membersPending}
                          onClick={closeAddForm}
                        >
                          {t("i18n.cancel")}
                        </button>
                        {blockedNames.length>0 && <span role="alert">{t("teams.memberStart.blockedNames",{names:blockedNames.join(", ")})}</span>}
                        {quotaExceeded && <span role="alert">{t("teams.memberStart.quotaBlocked")}</span>}
                        {!canStartReviewed && <span role="status">{t("teams.memberStart.unavailable")}</span>}
                        {membersProgress && membersProgress.total > 1 && (
                          <span className="agent-teams-dispatch-quota" aria-hidden="true" data-members-progress={membersProgress.done}>
                            {membersProgress.done}/{membersProgress.total}
                          </span>
                        )}
                        {!validAssignmentIdentity(addIdentity) && <span role="alert">{t("teams.memberModel.scopeUnavailable")}</span>}
                        {membersError && (
                          <span className="agent-teams-dispatch-result agent-teams-dispatch-result--failed" role="alert">
                            {membersError}
                          </span>
                        )}
                        {memberReceipts && memberReceipts.map((receipt) => {
                          const label = receipt.status === "spawned"
                            ? t("teams.dispatch.member.spawned")
                            : receipt.status === "respawned"
                              ? t("teams.dispatch.member.respawned")
                              : receipt.status === "failed"
                                ? t("teams.dispatch.member.failed")
                                : receipt.status === "uncertain"
                                  ? t("teams.dispatch.member.uncertain")
                                  : t("teams.dispatch.member.notSent");
                          return (
                            <span
                              key={receipt.name}
                              className={`agent-teams-dispatch-result agent-teams-dispatch-result--${receipt.status === "spawned" || receipt.status === "respawned" ? "ok" : "failed"}`}
                              data-member-status={receipt.status}
                            >
                              {receipt.name}: {label}
                              {receipt.reason ? ` — ${receipt.reason}` : ""}
                              {receipt.warning ? ` (${receipt.warning})` : ""}
                            </span>
                          );
                        })}
                      </div>
  );
  const directEntry = memberStartMount && createPortal(
    <div className="agent-teams-direct-member-start" data-testid="team-direct-member-start">
      <div className="agent-teams-direct-start-head">
        <button type="button" ref={startOpener} className="agent-teams-timeline-button"
          disabled={memberListBusy || (!directStart && (!readyToOpen || Boolean(confirming?.startsWith("add-member"))))}
          aria-expanded={directStart}
          onClick={()=>{
            if(directStart){closeAddForm();return;}
            if(!readyToOpen || !captureReview())return;
            setConfirming(null);setAddNames("");setMembersError(null);setDirectStart(true);
          }}>{t("teams.memberStart.title")}</button>
        {onRefreshRoster && <button type="button" className="agent-teams-timeline-button"
          disabled={memberListBusy} onClick={onRefreshRoster}>{t("teams.memberStart.checkRoster")}</button>}
        {(!readyToOpen && !directStart) && <span role="status">{t("teams.memberStart.unavailable")}</span>}
      </div>
      {runtimeGated && <MemberStartRecovery status={startRecovery.status} rows={startRecovery.rows} disabled={membersPending || !startRecovery.available} onCheck={()=>void checkStartRecovery()} scope={startRecovery.scope} journal={startRecovery.journal} reconciliationBusy={startRecovery.reconciliationBusy} reconcileAllowed={runtimeReady} feedback={startRecovery.feedback} onReconcile={startRecovery.reconcile} onCheckReceipt={startRecovery.checkReceipt}/>}
      {startEvidence && startEvidence.length>0 && <p role="status">{t("teams.memberStart.held",{names:startEvidence.join(", ")})}</p>}
      {directStart && renderAddForm()}
    </div>,memberStartMount);
  return (
    <div
      className="agent-teams-dispatch"
      data-testid="agent-teams-dispatch"
      aria-busy={loading || anyPending || membersPending}
    >
      {directEntry}
      <div className="agent-teams-dispatch-head">
        <span className="agent-teams-dispatch-title">{t("teams.dispatch.title")}</span>
        {batchTargets.length > 1 && (
          <button
            type="button"
            className="agent-teams-dispatch-refresh"
            data-testid="agent-teams-dispatch-batch"
            disabled={loading || anyPending}
            aria-expanded={batchConfirming}
            onClick={() => {
              if(batchConfirming){batchConfirmationRef.current=null;setBatchConfirming(false);}
              else {batchConfirmationRef.current=batchSignature;setBatchConfirming(true);}
            }}
          >
            {t("teams.dispatch.execute")}
            <span aria-hidden="true"> ×{batchTargets.length}</span>
          </button>
        )}
        <button
          type="button"
          className="agent-teams-dispatch-refresh"
          disabled={loading || !team}
          onClick={() => void refresh()}
        >
          {t("teams.dispatch.refresh")}
        </button>
      </div>

      {batchConfirming && batchTargets.length > 0 && (
        <div
          className="agent-teams-dispatch-confirm"
          role="group"
          aria-label={`${t("teams.dispatch.confirm")} ×${batchTargets.length}`}
          data-testid="agent-teams-dispatch-batch-confirm"
          onKeyDown={(event) => {
            // 内联确认区：Esc 只收起本次确认，stopPropagation 防它冒泡到全局
            // 「Esc 停止运行中的 agent」。
            if (event.key !== "Escape") return;
            event.stopPropagation();
            event.preventDefault();
            setBatchConfirming(false);
            batchConfirmationRef.current=null;
          }}
        >
          <span className="agent-teams-dispatch-confirm-label">{t("teams.dispatch.confirm")}</span>
          <button
            type="button"
            className="agent-teams-dispatch-execute"
            disabled={anyPending}
            onClick={() => void runBatch()}
          >
            {t("teams.dispatch.execute")}
            <span aria-hidden="true"> ×{batchTargets.length}</span>
          </button>
          <button type="button" className="agent-teams-dispatch-inline" onClick={() => {batchConfirmationRef.current=null;setBatchConfirming(false);}}>
            {t("i18n.cancel")}
          </button>
        </div>
      )}

      {!team ? null : (
        <>
          {(!scope || evidence===null || evidenceWriteUnavailable) && (
            <p className="agent-teams-dispatch-error" role="alert" data-testid="agent-teams-assignment-scope-unavailable">
              {t("teams.dispatch.incompleteSnapshot")}
            </p>
          )}
          {/* A disappeared suggestion must not hide its unresolved ticket lock. */}
          {scopedEvidence.filter(record=>(record.readback || ["pending","uncertain","conflict"].includes(record.phase)) &&
            !suggestions.some(item=>item.ticketId===record.ticketId&&item.kind!=="add-member" &&
              (!record.readback || suggestionRowKey(item)===record.rowKey))).map(record=>(
            <p key={record.clientRequestId} className="agent-teams-dispatch-result" role="status" data-testid="agent-teams-assignment-retained">
              {ticketSubjects?.[record.ticketId]??record.ticketId}: {!record.readback && (record.phase==="conflict"?t("teams.dispatch.conflict"):t("teams.dispatch.assignmentUncertain"))}
              {(record.readback || record.phase==="uncertain" || (record.phase==="pending"&&!isEvidenceRunning(record))) &&
                <AssignmentReceiptReadback key={record.clientRequestId} record={record} outcomeLabel={record.outcome?outcomeText(record.outcome,undefined,t):undefined}/>}
              {record.phase==="conflict"&&<button type="button" className="agent-teams-dispatch-inline" onClick={()=>void refreshConflict(record)}>{t("teams.dispatch.refresh")}</button>}
            </p>
          ))}
          {dependencyBlocks.length>0 && (
            <p className="agent-teams-dispatch-dependency-warning" role="status" data-testid="dispatch-dependency-blocks">
              {t("teams.dispatch.dependencyBlocked",{count:dependencyBlocks.length,names:dependencyBlocks.slice(0,3).map(block=>ticketSubjects?.[block.ticketId]??block.ticketId).join(", ")})}
            </p>
          )}
          {/* 加载失败只挂错误条：保留上一份成功快照（见 refresh 的 catch 注释）。 */}
          {loadError && (
            <p className="agent-teams-dispatch-error" role="alert">
              {t("teams.dispatch.loadFailed", { error: loadError })}
            </p>
          )}
          {loading && !workload && !loadError ? (
            <p className="agent-teams-dispatch-empty">{t("i18n.loading")}</p>
          ) : !workload && loadError ? null : suggestions.length === 0 ? (
            <p className="agent-teams-dispatch-empty">{t("teams.dispatch.empty")}</p>
          ) : (
            <ul className="agent-teams-dispatch-list" aria-busy={anyPending}>
              {suggestions.map((suggestion) => {
                const rowKey = suggestionRowKey(suggestion);
                const subject = ticketSubjects?.[suggestion.ticketId] ?? suggestion.ticketId;
                const toMember = selectedTo[rowKey] ?? suggestion.toMember ?? "";
                const isAddMember = suggestion.kind === "add-member";
                const record=isAddMember?undefined:resultFor(suggestion);
                const inFlight=!!record && record.phase==="pending" && isEvidenceRunning(record);
                const result=record&&!inFlight?{
                  phase:record.phase==="pending"?"uncertain":record.phase,
                  text:record.phase==="delivered"&&record.outcome?outcomeText(record.outcome,undefined,t):
                    record.phase==="skipped"?t("teams.dispatch.skipped"):
                    record.phase==="conflict"?t("teams.dispatch.conflict"):t("teams.dispatch.assignmentUncertain"),
                }:null;
                const target=exactAssignmentTarget(assignmentTargets,toMember);
                const canAssign=!!scope && evidence!==null && !evidenceWriteUnavailable && !loadError && !!target && candidates.includes(toMember) && !record &&
                  !!dispatchBody(suggestion,toMember,"probe");
                const descKey = isAddMember
                  ? "teams.dispatch.addMemberHint"
                  : suggestion.kind === "reassign"
                    ? "teams.dispatch.reassign"
                    : "teams.dispatch.assign";
                const descParams: TranslationParams = isAddMember
                  ? {}
                  : suggestion.kind === "reassign"
                    ? { ticket: subject, from: suggestion.fromMember ?? "", member: toMember || suggestion.toMember || "" }
                    : { ticket: subject, member: toMember || suggestion.toMember || "" };
                return (
                  <li key={rowKey} className="agent-teams-dispatch-row" data-kind={suggestion.kind} data-busy={inFlight ? "true" : undefined}>
                    <div className="agent-teams-dispatch-row-main">
                      <span className="agent-teams-dispatch-desc">{t(descKey, descParams)}</span>
                      <span className="agent-teams-dispatch-reason">{t("teams.dispatch.reason", { reason: suggestion.reason })}</span>
                    </div>
                    {result && (
                      // aria-live + tabIndex=-1：异步结果既会播报，也能被程序聚焦
                      // （原来结果只是普通 span，键盘/读屏用户完全收不到派发结局）。
                      <span
                        ref={(node) => setRowNodes(rowKey, "result", node)}
                        className={`agent-teams-dispatch-result agent-teams-dispatch-result--${result.phase}`}
                        data-dispatch-result={result.phase}
                        data-assignment-receipt-id={record?.receipt?.assignmentId}
                        data-assignment-receipt-status={record?.receipt?.status}
                        tabIndex={-1}
                        role="status"
                        aria-live="polite"
                      >
                        {result.text}
                        {record && (record.readback || record.phase==="uncertain" || (record.phase==="pending"&&!isEvidenceRunning(record))) &&
                          <AssignmentReceiptReadback key={record.clientRequestId} record={record} outcomeLabel={record.outcome?outcomeText(record.outcome,undefined,t):undefined}/>}
                        {result.phase === "conflict" && record && (
                          <button type="button" className="agent-teams-dispatch-inline" onClick={() => void refreshConflict(record)}>
                            {t("teams.dispatch.refresh")}
                          </button>
                        )}
                      </span>
                    )}
                    {confirming === rowKey && !isAddMember && canAssign && (
                      <div
                        className="agent-teams-dispatch-confirm"
                        role="group"
                        aria-label={t("teams.dispatch.confirm")}
                        onKeyDown={(event) => {
                          if (event.key !== "Escape") return;
                          event.stopPropagation();
                          event.preventDefault();
                          confirmationRef.current=null;
                          setConfirming(null);
                          // 焦点还给发起「执行」的按钮，别丢到 body。
                          setFocusRequest({ key: rowKey, target: "execute", nonce: Date.now() });
                        }}
                      >
                        <span className="agent-teams-dispatch-confirm-label">{t("teams.dispatch.reassignTo")}</span>
                        <AppSelect
                          className="agent-teams-dispatch-select"
                          aria-label={t("teams.dispatch.reassignTo")}
                          value={toMember}
                          placeholder={t("teams.dispatch.reassignTo")}
                          disabled={inFlight || candidates.length === 0}
                          onValueChange={(next) => {
                            const chosen=exactAssignmentTarget(assignmentTargets,next);
                            if(!scope || !chosen){confirmationRef.current=null;setConfirming(null);return;}
                            confirmationRef.current={rowKey,scope,signature:confirmationSignature(suggestion,chosen)};
                            setSelectedTo(prev=>({...prev,[rowKey]:next}));
                          }}
                          options={candidates.map((name) => ({ value: name, label: name }))}
                        />
                        {candidates.length === 0 && (
                          <span className="agent-teams-dispatch-confirm-note">{t("teams.dispatch.noIdle")}</span>
                        )}
                        <button
                          type="button"
                          ref={(node) => setRowNodes(rowKey, "confirm", node)}
                          className="agent-teams-dispatch-execute"
                          disabled={inFlight || !toMember || !candidates.includes(toMember) || !canAssign ||
                            confirmationRef.current?.signature!==confirmationSignature(suggestion,target!)}
                          onClick={() => void execute(suggestion, toMember)}
                        >
                          {inFlight ? t("teams.dispatch.inFlight") : t("teams.dispatch.confirm")}
                        </button>
                        <button
                          type="button"
                          className="agent-teams-dispatch-inline"
                          disabled={inFlight}
                          onClick={() => {
                            confirmationRef.current=null;
                            setConfirming(null);
                            setFocusRequest({ key: rowKey, target: "execute", nonce: Date.now() });
                          }}
                        >
                          {t("i18n.cancel")}
                        </button>
                      </div>
                    )}
                    {confirming === rowKey && isAddMember && (
                      renderAddForm()
                    )}
                    {!result && confirming !== rowKey && (
                      <button
                        type="button"
                        ref={(node) => setRowNodes(rowKey, "execute", node)}
                        className="agent-teams-dispatch-execute"
                        disabled={inFlight || (isAddMember ? (memberListBusy || directStart || (runtimeGated && !readyToOpen)) : !canAssign)}
                        onClick={() => {
                          const next = confirming === rowKey ? null : rowKey;
                          if(isAddMember && (directStart || memberListBusy || (runtimeGated && !readyToOpen) || !captureReview()))return;
                          if(!isAddMember){
                            if(!canAssign||!scope||!target)return;
                            confirmationRef.current={rowKey,scope,signature:confirmationSignature(suggestion,target)};
                          }
                          setConfirming(next);
                          // 展开确认区后，原来这个按钮会被替换掉：主动把焦点搬到
                          // 确认按钮上（否则焦点掉到 body，键盘用户直接迷路）。
                          if (next && !isAddMember) setFocusRequest({ key: rowKey, target: "confirm", nonce: Date.now() });
                        }}
                      >
                        {inFlight ? t("teams.dispatch.inFlight") : t("teams.dispatch.execute")}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      <p className="agent-teams-dispatch-running-note" data-testid="agent-teams-dispatch-running-note">
        {t("teams.dispatch.runningNote")}
      </p>
    </div>
  );
}
