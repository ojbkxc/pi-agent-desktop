/**
 * 团队运行时控件（暂停 / 恢复 / 成员运行时）——服务端核心。
 * 对齐 cc-haha `agentTeams.runtime.*`（desktop AgentTeamsRuntimeControls +
 * src/server/services/teamRuntimeControlService.ts）的可观测语义：
 *
 * 状态机（三态，cc-haha 同款）：
 * - `running`  团队在跑。**sidecar 缺失 = 从未暂停**（全新团队 / 重启后 sidecar 丢失
 *   都按 running 起算——pi 不依赖 sidecar 存在性判定「在跑」）；
 * - `paused`   全员已停（逐成员 release(tombstone:false) 回执确认），**只有 paused 能改
 *   成员运行时**（cc-haha「Pause again before editing」同款门禁）；
 * - `partial`  暂停/恢复过程中部分成员未确认（memberErrors），可再暂停一次收敛。
 *
 * 与 cc-haha 的 pi 适配（口径差异，勿当 bug 修）：
 * - 成员停/复活用 pi-team lifecycle 的 `release(tombstone:false)` / `ensureLive`，
 *   不是 CLI worker 进程（pi 的成员是子 agent 会话）；
 * - **lead 会话不进 release**：新版暂停在服务端校验完整团队身份后仅终止真实负责人当前生成；
 *   不使用客户端当前聊天的 abort 回调，不创建或唤醒会话。旧请求仍仅停成员；
 * - sidecar 落在团队目录 `runtime-control.json`（与 config/plan 同族），身份
 *   {leadSessionId, incarnationId} 由客户端携带（workbench 快照），首次写盘建档，
 *   之后每次写盘 CAS 校验（身份不符 409，同 pi-team incarnation 语义）；
 * - 不提供 pausing/resuming 瞬态：客户端用 pauseRequested / operation 表达。
 *
 * 本模块不 import pi-team：release / ensureLive / 读盘全部由调用方注入（route 接真实
 * registry 与磁盘），因此可以纯单测。
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as lockfile from "proper-lockfile";
import { isRuntimeRecord } from "./team-engine/runtimeControlRecord";
import { drainTeamExecutionReservations } from "./team-engine/teamExecutionReservations";
export { isRuntimeRecord } from "./team-engine/runtimeControlRecord";
import { mergeRosterMembers, readPlanRosterMembers, type RosterMember } from "./agent-teams-roster";
import { enqueueTeamMutation, withTeamConfigLock } from "./agent-teams-swimlane-store";

/** 运行时控件三态（cc-haha teamRuntimeControlStatusSchema 的桌面子集）。 */
export type RuntimeControlStatus = "running" | "paused" | "partial";

/** 视图里的成员状态（cc-haha TeamRuntimeControlView.members.status）。 */
export type RuntimeControlMemberStatus = "paused" | "running" | "waiting" | "completed" | "failed";

/** 成员生命周期状态 → 视图状态。idle = 等活，parked = 已停，aborted = 失败。 */
export interface RuntimeControlMemberView {
  agentId: string;
  sessionId: string;
  name: string;
  status: RuntimeControlMemberStatus;
  error?: string;
  /** 当前运行时（编辑弹框的初值）：config.members 优先，plan 独有成员取 plan.runtime。 */
  providerId: string;
  modelId: string;
  effortLevel: string | null;
}

export interface RuntimeControlView {
  schemaVersion: 1;
  teamName: string;
  leadSessionId: string;
  incarnationId: string;
  revision: number;
  epoch: number;
  status: RuntimeControlStatus;
  updatedAt: number;
  pausedAt?: number;
  error?: string;
  memberErrors?: Record<string, string>;
  members: RuntimeControlMemberView[];
  /** 可被 resume 复活的成员数（status=paused 的账面成员）。 */
  resumeEligibleCount: number;
  /** Partial pause is not a completed stop; never resume from it. */
  resumeBlocked?: boolean;
  partialOperation?: "pause" | "resume";
  resumeRequestId?: string;
}

/** sidecar 落盘记录（cc-haha TeamRuntimeControlRecord 的桌面子集）。 */
export interface RuntimeControlRecord {
  schemaVersion: 1;
  teamName: string;
  leadSessionId: string;
  incarnationId: string;
  revision: number;
  epoch: number;
  status: RuntimeControlStatus;
  ownerId: string;
  updatedAt: number;
  pausedAt?: number;
  error?: string;
  memberErrors?: Record<string, string>;
  resume?: {
    requestId: string;
    epoch: number;
    createdAt: number;
    eligibleSessionIds: string[];
    startedSessionIds: string[];
  };
}

/** 带 HTTP 语义的错误（route 直接转 status + message）。 */
export class RuntimeControlError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "RuntimeControlError";
  }
}

export interface RuntimeControlIdentity {
  leadSessionId: string;
  incarnationId: string;
}

interface RuntimeTeamState {
  rawName:string;
  incarnationId:string;
  members:RosterMember[];
  /** Every durable start hold, including malformed or hidden roster rows. */
  pendingStartCount?:number;
}
type RuntimeLifeEntry={status?:unknown;sessionId?:unknown;lastError?:unknown;generation?:unknown;
  scopedReviveIntent?:unknown;scopedReviveIntentInvalid?:unknown};

export interface RuntimeControlDeps {
  /**
   * 按**目录名**读团队状态：原始名 + 合并名册（config ∪ plan，与泳道 buildRoster 一致）
   * + incarnationId（plan 优先，无 plan 用目录名）。团队不存在返回 null。
   */
  readTeamState: (teamDirName: string) => Promise<RuntimeTeamState | null>;
  /** 按目录名读 lifecycle.json 成员条目（缺文件返回空表）。status 宽读（磁盘容错）。 */
  readLifecycle: (teamDirName: string) => Promise<Record<string, RuntimeLifeEntry>>;
  /** 真实 lead 会话 id（config → desktop-lead 标记 → 成员会话反推）；无证据返回 null。 */
  resolveLead: (teamDirName: string) => Promise<string | null>;
  /** 逐成员 release(tombstone:false)：返回操作后的回执（status/generation/sessionId）。 */
  release: (rawTeamName: string, memberName: string, expected?: {generation:number;sessionId?:string}) => Promise<{ name?: string; status: string; generation?: number; sessionId?: string }>;
  /** Only scoped pause opts require this server-side live generation guard. */
  assertPauseScope?: () => Promise<void>;
  abortLead?: (sessionId: string, verify: () => Promise<void>) => Promise<"stopped" | "already-stopped" | "unknown">;
  /** 逐成员 ensureLive（pi-team 唯一 revive 编排）：返回复活后的会话。 */
  ensureLive: (rawTeamName: string, memberName: string, scope?: {
    expectedSessionId:string; expectedGeneration:number; expectedStatus:"parked"|"aborted";
    assertCurrent:(entry:{sessionId?:string;generation:number;status:string;scopedReviveIntent?:unknown;scopedReviveIntentInvalid?:unknown})=>Promise<void>;
  }) => Promise<{ sessionId?: string }>;
  /** Independent in-process session evidence, not the lifecycle ledger. */
  probeRunning: (sessionId: string) => Promise<boolean>;
  probeAlive: (sessionId: string) => Promise<boolean>;
}

/** lifecycle 条目的宽读形态（memberViewStatus 只认四态字符串，其余按 waiting）。 */
function memberViewStatus(
  entry: { status?: unknown; lastError?: unknown } | undefined,
): RuntimeControlMemberStatus {
  if (!entry || typeof entry.status !== "string") return "waiting";
  switch (entry.status) {
    case "running":
      return "running";
    case "parked":
      return "paused";
    case "aborted":
      return "failed";
    default:
      return "waiting"; // idle / 未知值：TTL 窗口内或磁盘旧账，视为等活
  }
}

/** sidecar 锁与原子写的重试口径（与 plan-write 同族）。 */
const RUNTIME_CONTROL_LOCK_RETRIES = { retries: 10, minTimeout: 5, maxTimeout: 100 } as const;
const RENAME_RETRY_MAX_ATTEMPTS = 23;

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Only absence is an uninitialized runtime. Never overwrite unreadable or unknown-version state. */
async function readRecord(teamDir: string): Promise<RuntimeControlRecord | null> {
  let content: string;
  try {
    content = await readFile(join(teamDir, "runtime-control.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new RuntimeControlError("无法读取团队运行时记录，请检查文件与权限", 500);
  }
  try {
    const record: unknown = JSON.parse(content);
    if (isRuntimeRecord(record)) return record;
  } catch {
    // Do not expose file contents; the caller gets the same actionable error as for invalid schema.
  }
  throw new RuntimeControlError("团队运行时记录损坏或版本不受支持，请检查 runtime-control.json 后刷新", 409);
}

type RuntimeLife = Awaited<ReturnType<RuntimeControlDeps["readLifecycle"]>>;

/** An explicit pending start/revive intent is an unknown host effect,
 * even if it has no registered session or the previous row says parked. */
function unresolvedMemberEffects(state:RuntimeTeamState,lifecycle:RuntimeLife,admitted?:{name:string;intent:unknown}):Record<string,string>{
  const conflicts:Record<string,string>={};
  if(state.pendingStartCount)conflicts["team-pending-start"]=`有 ${state.pendingStartCount} 个成员启动结果未确认，请先核对原启动回执；不能判定已暂停或恢复。`;
  const revives=Object.entries(lifecycle).filter(([name,entry])=>entry&&typeof entry==="object"&&
    (Object.hasOwn(entry,"scopedReviveIntent")||Object.hasOwn(entry,"scopedReviveIntentInvalid"))&&
    !(admitted&&name===admitted.name&&entry.scopedReviveIntent!==undefined&&
      !Object.hasOwn(entry,"scopedReviveIntentInvalid")&&JSON.stringify(entry.scopedReviveIntent)===JSON.stringify(admitted.intent))).length;
  if(revives)conflicts["team-pending-revive"]=`有 ${revives} 个成员复活结果未确认，请核对原会话；不能自动重派或判定已暂停。`;
  return conflicts;
}
function assertNoUnresolvedExceptAdmitted(state:RuntimeTeamState,lifecycle:RuntimeLife,admitted?:{name:string;intent:unknown}){
  if(Object.keys(unresolvedMemberEffects(state,lifecycle,admitted)).length)
    throw new RuntimeControlError("成员启动或复活结果尚未确认，请先人工核对；不会继续自动暂停、恢复或修改。",409);
}
export function assertNoUnresolvedRuntimeMemberEffects(state:RuntimeTeamState,lifecycle:RuntimeLife){
  assertNoUnresolvedExceptAdmitted(state,lifecycle);
}

/** A recorded stop is not durable permission to ignore new/active workers. */
function ledgerPauseConflicts(leadSessionId:string,lifecycle:RuntimeLife) {
  const conflicts:Record<string,string>={};
  for(const [name,entry] of Object.entries(lifecycle)) {
    if(typeof entry.sessionId==="string" && entry.sessionId && entry.sessionId!==leadSessionId &&
      (entry.status==="running"||entry.status==="idle")) conflicts[entry.sessionId]=`成员「${name}」的生命周期不再处于暂停状态，请核对。`;
  }
  return conflicts;
}
async function runningPauseConflicts(leadSessionId:string,state:RuntimeTeamState,lifecycle:RuntimeLife,deps:RuntimeControlDeps) {
  const conflicts={...ledgerPauseConflicts(leadSessionId,lifecycle),...unresolvedMemberEffects(state,lifecycle)};
  const sessions=new Set([leadSessionId,...state.members.map(member=>member.sessionId??""),
    ...Object.values(lifecycle).map(entry=>typeof entry.sessionId==="string"?entry.sessionId:"")]);
  for(const session of sessions) {
    if(session && await deps.probeRunning(session))conflicts[session]="该会话仍在运行，请先核对暂停结果。";
  }
  return conflicts;
}
function pauseDriftView(view:RuntimeControlView,conflicts:Record<string,string>):RuntimeControlView {
  if(!Object.keys(conflicts).length)return view;
  return {...view,status:"partial",partialOperation:"pause",resumeBlocked:true,
    error:Object.hasOwn(conflicts,"team-pending-start")||Object.hasOwn(conflicts,"team-pending-revive")
      ?"已记录的暂停存在未确认成员启动或复活，请人工核对原始回执；不得继续恢复或修改。"
      :"已记录的暂停与当前会话状态不一致，请重新审阅并明确暂停。",
    memberErrors:{...view.memberErrors,...conflicts}};
}

/** 视图：record（缺省 running）+ 合并名册 + lifecycle 条目。leadSessionId 缺省用真实解析值。 */
export function buildView(
  record: RuntimeControlRecord | null,
  state: RuntimeTeamState,
  lifecycle: RuntimeLife,
  resolvedLead: string | null,
  now: number = Date.now(),
): RuntimeControlView {
  const members: RuntimeControlMemberView[] = [];
  for (const member of state.members) {
    const entry = lifecycle[member.name];
    const sessionId = (typeof entry?.sessionId === "string" ? entry.sessionId : "") || (member.sessionId ?? "");
    const status = memberViewStatus(entry);
    const lastError = typeof entry?.lastError === "string" && entry.lastError ? entry.lastError : null;
    members.push({
      agentId: member.agentId,
      sessionId,
      name: member.name,
      status,
      providerId: member.runtime?.providerId ?? "",
      modelId: member.runtime?.modelId ?? "",
      effortLevel: member.runtime?.effortLevel ?? null,
      ...(lastError ? { error: lastError } : {}),
    });
  }
  const view:RuntimeControlView = {
    schemaVersion: 1,
    teamName: state.rawName,
    leadSessionId: record?.leadSessionId ?? resolvedLead ?? "",
    incarnationId: record?.incarnationId ?? state.incarnationId,
    revision: record?.revision ?? 1,
    epoch: record?.epoch ?? 0,
    status: record?.status ?? "running",
    updatedAt: record?.updatedAt ?? now,
    ...(record?.pausedAt !== undefined ? { pausedAt: record.pausedAt } : {}),
    ...(record?.error ? { error: record.error } : {}),
    ...(record?.memberErrors ? { memberErrors: record.memberErrors } : {}),
    members,
    resumeEligibleCount: members.filter((member) => member.status === "paused").length,
    resumeBlocked: record?.status==="partial" && record.resume?.epoch!==record.epoch,
    ...(record?.status==="partial" ? {partialOperation:record.resume?.epoch===record.epoch?"resume" as const:"pause" as const}:{}),
    ...(record?.resume && record.resume.epoch===record.epoch ? {resumeRequestId:record.resume.requestId}:{}),
  };
  const unresolved=unresolvedMemberEffects(state,lifecycle);
  if(record?.status==="paused")return pauseDriftView(view,{...ledgerPauseConflicts(record.leadSessionId,lifecycle),...unresolved});
  if(Object.keys(unresolved).length)return {...view,
    error:"存在待人工核对的成员启动或复活回执，请先明确原操作结果。",
    memberErrors:{...view.memberErrors,...unresolved},
    ...(record?.status==="partial"?{resumeBlocked:true}:{})};
  return view;
}

/**
 * 只读视图（GET 用）。团队不存在 ⇒ null。
 */
export async function readRuntimeControlView(
  teamDirName: string,
  dirFor: (name: string) => string,
  deps: RuntimeControlDeps,
): Promise<RuntimeControlView | null> {
  const teamDir = dirFor(teamDirName);
  const state = await deps.readTeamState(teamDirName);
  if (!state) return null;
  const [record, lifecycle, resolvedLead] = await Promise.all([
    readRecord(teamDir),
    deps.readLifecycle(teamDirName),
    deps.resolveLead(teamDirName),
  ]);
  if (record && (record.teamName !== state.rawName || record.incarnationId !== state.incarnationId
    || record.leadSessionId !== resolvedLead)) {
    throw new RuntimeControlError("团队运行时记录身份已变化或无法确认，请刷新后核对", 409);
  }
  const view=buildView(record,state,lifecycle,resolvedLead);
  if(record?.status==="paused")return pauseDriftView(view,await runningPauseConflicts(record.leadSessionId,state,lifecycle,deps));
  return view;
}

/** 读团队状态的磁盘默认实现（config + plan 合并名册 + incarnationId）。 */
export async function readTeamStateForRuntime(
  teamDirName: string,
  dirFor: (name: string) => string,
): Promise<RuntimeTeamState | null> {
  const teamDir = dirFor(teamDirName);
  const config = await readJson<{ name?: unknown; leadSessionId?: unknown; members?: unknown }>(join(teamDir, "config.json"));
  if (!config || !Array.isArray(config.members)) return null;
  const rosterMembers: RosterMember[] = [];
  let pendingStartCount=0;
  for (const item of config.members) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if(Object.hasOwn(record,"scopedStartIntent"))pendingStartCount++;
    const agentId = typeof record.agentId === "string" ? record.agentId : "";
    const name = typeof record.name === "string" ? record.name : "";
    if (!agentId || !name) continue;
    const sessionId = typeof record.sessionId === "string" && record.sessionId ? record.sessionId : undefined;
    const runtime = {
      ...(typeof record.providerId === "string" ? { providerId: record.providerId } : {}),
      ...(typeof record.model === "string" ? { modelId: record.model } : {}),
      ...(typeof record.effortLevel === "string" ? { effortLevel: record.effortLevel } : {}),
    };
    rosterMembers.push({ agentId, name, ...(sessionId ? { sessionId } : {}), runtime });
  }
  const plan = await readPlanRosterMembers(teamDir);
  const planFull = await readJson<{ incarnationId?: unknown }>(join(teamDir, "plan.json"));
  return {
    rawName: typeof config.name === "string" ? config.name : "",
    incarnationId: typeof planFull?.incarnationId === "string" && planFull.incarnationId ? planFull.incarnationId : teamDirName,
    members: mergeRosterMembers(rosterMembers, plan),
    ...(pendingStartCount?{pendingStartCount}:{}),
  };
}

/** sidecar 原子写：临时文件 + rename（Windows 瞬时错误有界退避），失败清临时。 */
async function writeRecordWithRetry(teamDir: string, record: RuntimeControlRecord, beforeCommit?:()=>Promise<void>): Promise<void> {
  const target = join(teamDir, "runtime-control.json");
  const temp = join(teamDir, `runtime-control.json.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    for (let attempt = 0; ; attempt += 1) {
      try {
        await beforeCommit?.();
        await rename(temp, target);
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
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** 身份校验：record 存在且身份不符 ⇒ 409（pi-team incarnation 同款）。 */
function assertIdentity(record: RuntimeControlRecord | null, identity: RuntimeControlIdentity): void {
  if (!record) return;
  if (record.leadSessionId !== identity.leadSessionId || record.incarnationId !== identity.incarnationId) {
    throw new RuntimeControlError("团队身份已变化（lead 会话或代际不符），请刷新后重试", 409);
  }
}

async function assertCurrentIdentity(
  teamDirName: string,
  state: { rawName: string; incarnationId: string },
  deps: RuntimeControlDeps,
  identity: RuntimeControlIdentity,
  record: RuntimeControlRecord | null,
): Promise<void> {
  assertIdentity(record, identity);
  const lead = await deps.resolveLead(teamDirName);
  if (state.incarnationId !== identity.incarnationId || lead !== identity.leadSessionId
    || (record && record.teamName !== state.rawName)) {
    throw new RuntimeControlError("团队身份已变化或无法确认，请刷新后重试", 409);
  }
}

/** 下一个 revision：无 sidecar 时视图虚拟 revision=1（running 起点），首写落 2。 */
function nextRevision(record: RuntimeControlRecord | null): number {
  return (record?.revision ?? 1) + 1;
}

/**
 * 暂停团队（cc-haha pauseReviewedTeam 同款语义，pi 适配）：
 * 逐成员 release(tombstone:false)（**不含 lead**——lead 是用户会话，停生成由客户端做），
 * 回执全部 parked ⇒ paused；任一失败 ⇒ partial + memberErrors（可再暂停一次收敛）。
 */
export async function pauseTeamRuntime(
  teamDirName: string,
  dirFor: (name: string) => string,
  deps: RuntimeControlDeps,
  identity: RuntimeControlIdentity,
  options: { abortLead?: boolean; expectedRevision?: number } = {},
): Promise<RuntimeControlView> {
  const teamDir = dirFor(teamDirName);
  if (!await deps.readTeamState(teamDirName)) throw new RuntimeControlError("团队不存在", 404);

  const release = await lockfile.lock(join(teamDir, "runtime-control.json"), {
    lockfilePath: `${join(teamDir, "runtime-control.json")}.lock`,
    realpath: false,
    retries: { ...RUNTIME_CONTROL_LOCK_RETRIES },
  });
  try {
    let record = await readRecord(teamDir);
    const state = await deps.readTeamState(teamDirName);
    if (!state) throw new RuntimeControlError("团队不存在", 404);
    if (!state.rawName) throw new RuntimeControlError("团队配置缺少 name，无法定位生命周期实例", 400);
    await assertCurrentIdentity(teamDirName, state, deps, identity, record);
    if (options.expectedRevision !== undefined && options.expectedRevision !== (record?.revision ?? 1)) {
      throw new RuntimeControlError("团队运行时版本已变化，请刷新后重新审阅",409);
    }
    if (options.abortLead && (!deps.assertPauseScope || !deps.abortLead)) {
      throw new RuntimeControlError("无法确认负责人的暂停能力，未发出操作",409);
    }
    const verify = async () => {
      await deps.assertPauseScope?.();
      const current = await deps.readTeamState(teamDirName);
      if (!current || current.rawName !== state.rawName) throw new RuntimeControlError("团队已变化；先前操作结果待核对",409);
      await assertCurrentIdentity(teamDirName,current,deps,identity,record);
      const persisted=await readRecord(teamDir);
      if (JSON.stringify(persisted)!==JSON.stringify(record)) throw new RuntimeControlError("运行时记录已变化，先前操作结果待核对",409);
    };
    await verify();
    const lifecycle = await deps.readLifecycle(teamDirName);
    // Do not close a running epoch or stop a guessed previous session when
    // reconciliation of its unknown start/revive must happen first.
    assertNoUnresolvedRuntimeMemberEffects(state,lifecycle);
    if (record?.status === "paused" && !options.abortLead) throw new RuntimeControlError("团队已暂停，无需再暂停", 409);
    const readCurrentUnresolved=async()=>{
      const current=await deps.readTeamState(teamDirName);
      if(!current||current.rawName!==state.rawName)throw new RuntimeControlError("团队名册已变化，暂停结果待核对",409);
      await assertCurrentIdentity(teamDirName,current,deps,identity,record);
      return unresolvedMemberEffects(current,await deps.readLifecycle(teamDirName));
    };
    if(record?.status==="paused" && !Object.keys(await runningPauseConflicts(identity.leadSessionId,state,lifecycle,deps)).length)
      throw new RuntimeControlError("团队已暂停，无需再暂停",409);
    const leadName = (options.abortLead?state.members.find(member=>member.sessionId===identity.leadSessionId)?.name:state.members[0]?.name) ?? "";
    const memberErrors: Record<string,string> = {};
    const confirmed = new Map<string,{sessionId:string;generation?:number}>();
    let leadConfirmed = true;
    if (options.abortLead) {
      // Close admission durably before touching any session. If the process
      // exits here, the last persisted state is partial pause, never running.
      const closing:RuntimeControlRecord={
        schemaVersion:1,teamName:state.rawName,leadSessionId:identity.leadSessionId,
        incarnationId:identity.incarnationId,revision:nextRevision(record),epoch:(record?.epoch??0)+1,
        ownerId:`session:${identity.leadSessionId}`,status:"partial",updatedAt:Date.now(),
        error:"暂停尚未确认，已关闭新的团队执行准入。",
        ...(record?.resume?{resume:record.resume}:{}),
      };
      await writeRecordWithRetry(teamDir,closing,async()=>{
        await verify();
        if(Object.keys(await readCurrentUnresolved()).length)throw new RuntimeControlError("提交暂停前发现待核对成员；未关闭运行准入。",409);
      });
      record=closing;
      await verify();
      const drain=await drainTeamExecutionReservations(teamDir,1500);
      if(!drain.drained)memberErrors["team-admission"]=`暂停时尚有未确认的准入操作（在途 ${drain.pending}，结果不确定 ${drain.uncertain}），请核对。`;
      await verify();
      const unresolved=await readCurrentUnresolved();
      Object.assign(memberErrors,unresolved);
      if(Object.keys(unresolved).length)leadConfirmed=false;
      try {
        const result=leadConfirmed?await deps.abortLead!(identity.leadSessionId,async()=>{
          await verify();
          if(Object.keys(await readCurrentUnresolved()).length)throw new RuntimeControlError("发现待核对成员，未继续停止负责人。",409);
        }):"already-stopped";
        if(result==="unknown"){leadConfirmed=false;memberErrors[identity.leadSessionId]="负责人暂停结果待确认，请在负责人会话核对。";}
      } catch (error) {
        leadConfirmed=false;
        memberErrors[identity.leadSessionId]=error instanceof Error?error.message:String(error);
      }
      await verify();
    }
    const names = new Set(state.members.map(member=>member.name));
    const workers = [...state.members,...Object.keys(lifecycle).filter(name=>!names.has(name)).map((name):RosterMember=>({name,agentId:name}))];
    for (const member of workers) {
      // Stop only the authorized team. If the lead cannot be confirmed paused,
      // leave its workers alone rather than letting an active lead respawn them.
      if (!leadConfirmed || !member.name || member.name === leadName) continue;
      const entry=lifecycle[member.name];
      const sessionId=(typeof entry?.sessionId==="string"?entry.sessionId:"")||(member.sessionId??"");
      if(sessionId===identity.leadSessionId||!sessionId)continue;
      await verify();
      const unresolved=await readCurrentUnresolved();
      if(Object.keys(unresolved).length){Object.assign(memberErrors,unresolved);break;}
      if(options.abortLead){
        if(typeof entry?.generation!=="number" || entry.sessionId!==sessionId){
          if(await deps.probeAlive(sessionId)) memberErrors[sessionId]="缺少成员生命周期身份，未发送停止";
          continue;
        }
        const current=await deps.readTeamState(teamDirName);
        const currentMember=current?.members.find(m=>m.agentId===member.agentId&&m.name===member.name);
        const recentLife=await deps.readLifecycle(teamDirName);
        if(current){
          const unresolved=unresolvedMemberEffects(current,recentLife);
          if(Object.keys(unresolved).length){Object.assign(memberErrors,unresolved);break;}
        }
        const recent=recentLife[member.name];
        if((names.has(member.name)&&!currentMember)||recent?.sessionId!==entry?.sessionId||recent?.generation!==entry?.generation||
          (member.sessionId&&currentMember?.sessionId!==member.sessionId)) {
          memberErrors[sessionId]="成员身份已变化；未发送停止";
          continue;
        }
      }
      try{
        const beforeGeneration=entry?.generation;
        const receipt=await deps.release(state.rawName,member.name,
          options.abortLead&&typeof beforeGeneration==="number"?{generation:beforeGeneration,sessionId:typeof entry?.sessionId==="string"?entry.sessionId:undefined}:undefined);
        if(receipt.name!==member.name||receipt.status!=="parked"||
          (receipt.sessionId&&receipt.sessionId!==sessionId)||
          (typeof beforeGeneration==="number"&&!(typeof receipt.generation==="number"&&receipt.generation>beforeGeneration)))throw new Error(`成员 ${member.name} 停止回执身份或代数异常`);
        if(await deps.probeRunning(sessionId))throw new Error("成员停止后仍在运行，无法确认暂停");
        confirmed.set(member.name,{sessionId,generation:receipt.generation});
      }catch(error){memberErrors[sessionId||member.name]=error instanceof Error?error.message:String(error);}
      await verify();
    }
    const verifyFinalPause=async()=>{
      await verify();
      const fresh=await deps.readTeamState(teamDirName);
      if(!fresh)throw new RuntimeControlError("团队名册已变化，暂停结果待核对",409);
      const recent=await deps.readLifecycle(teamDirName);
      if(!options.abortLead)return unresolvedMemberEffects(fresh,recent);
      const conflicts=await runningPauseConflicts(identity.leadSessionId,fresh,recent,deps);
      const rosterKey=(members:RosterMember[])=>JSON.stringify(members.map(member=>[member.name,member.agentId,member.sessionId??""]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));
      if(rosterKey(state.members)!==rosterKey(fresh.members) || Object.keys(recent).some(name=>!Object.hasOwn(lifecycle,name)))conflicts["team-roster"]="暂停期间团队名册或生命周期发生变化，请核对。";
      for(const [name,receipt] of confirmed) {
        const actual=recent[name];
        if(actual?.sessionId!==receipt.sessionId || actual?.generation!==receipt.generation || actual.status!=="parked")conflicts[receipt.sessionId]="成员暂停证据已变化，请核对。";
      }
      return conflicts;
    };
    Object.assign(memberErrors,await verifyFinalPause());

    const now = Date.now();
    const next: RuntimeControlRecord = {
      schemaVersion: 1,
      teamName: state.rawName,
      leadSessionId: identity.leadSessionId,
      incarnationId: identity.incarnationId,
      revision: nextRevision(record),
      epoch: options.abortLead ? record!.epoch : (record?.epoch ?? 0) + 1,
      status: Object.keys(memberErrors).length > 0 ? "partial" : "paused",
      ownerId: `session:${identity.leadSessionId}`,
      updatedAt: now,
      pausedAt: now,
      ...(Object.keys(memberErrors).length > 0
        ? {
            error: "部分停止操作未确认，请先在负责人及成员会话核对状态。",
            memberErrors,
          }
        : { error: undefined, memberErrors: undefined }),
      ...(record?.resume ? { resume: record.resume } : {}),
    };
    await writeRecordWithRetry(teamDir, next, async()=>{
      const recent=await verifyFinalPause();
      if(Object.keys(recent).some(key=>!Object.hasOwn(memberErrors,key)))throw new RuntimeControlError("暂停提交前检测到新活动，结果待核对",409);
    });
    const updated=await deps.readTeamState(teamDirName);
    if(!updated||updated.rawName!==state.rawName||updated.incarnationId!==state.incarnationId)
      throw new RuntimeControlError("暂停回执身份已变化，结果待核对。",409);
    return buildView(next,updated,await deps.readLifecycle(teamDirName),null,now);
  } finally {
    await release().catch(() => undefined);
  }
}

/**
 * 恢复团队（cc-haha resumeReviewedTeam 同款语义，pi 适配）：
 * 逐成员 ensureLive 复活 parked/aborted 成员，全部成功 ⇒ running；任一失败 ⇒ partial。
 * 返回视图（含 resume 记录：requestId / eligible / started 会话 id）。
 */
export async function resumeTeamRuntime(
  teamDirName: string,
  dirFor: (name: string) => string,
  deps: RuntimeControlDeps,
  identity: RuntimeControlIdentity,
  requestId: string,
  options: {expectedRevision?:number} = {},
): Promise<RuntimeControlView> {
  const teamDir = dirFor(teamDirName);
  if (!await deps.readTeamState(teamDirName)) throw new RuntimeControlError("团队不存在", 404);

  const release = await lockfile.lock(join(teamDir, "runtime-control.json"), {
    lockfilePath: `${join(teamDir, "runtime-control.json")}.lock`,
    realpath: false,
    retries: { ...RUNTIME_CONTROL_LOCK_RETRIES },
  });
  try {
    const record = await readRecord(teamDir);
    const state = await deps.readTeamState(teamDirName);
    if (!state) throw new RuntimeControlError("团队不存在", 404);
    if (!state.rawName) throw new RuntimeControlError("团队配置缺少 name，无法定位生命周期实例", 400);
    await assertCurrentIdentity(teamDirName, state, deps, identity, record);
    if (!record || record.status === "running") {
      throw new RuntimeControlError("团队未在暂停状态，无需恢复", 409);
    }
    if(record.status==="partial" && record.resume?.epoch!==record.epoch) {
      throw new RuntimeControlError("团队暂停尚未确认，请先核对并完成暂停，不得恢复",409);
    }
    const scoped=options.expectedRevision!==undefined;
    if(scoped && (!deps.assertPauseScope || record.revision!==options.expectedRevision || record.resume?.requestId===requestId)) {
      throw new RuntimeControlError("团队运行时版本或恢复请求已变化，请刷新后审阅",409);
    }
    const verify=async()=>{
      if(!scoped)return;
      await deps.assertPauseScope!();
      const current=await deps.readTeamState(teamDirName);
      if(!current||current.rawName!==state.rawName)throw new RuntimeControlError("团队已变化；恢复结果待核对",409);
      await assertCurrentIdentity(teamDirName,current,deps,identity,record);
      if(JSON.stringify(await readRecord(teamDir))!==JSON.stringify(record))throw new RuntimeControlError("运行时记录已变化，恢复结果待核对",409);
    };
    await verify();

    const lifecycle = await deps.readLifecycle(teamDirName);
    assertNoUnresolvedRuntimeMemberEffects(state,lifecycle);
    const readCurrentUnresolved=async()=>{
      const current=await deps.readTeamState(teamDirName);
      if(!current||current.rawName!==state.rawName)throw new RuntimeControlError("团队名册已变化，恢复结果待核对",409);
      await assertCurrentIdentity(teamDirName,current,deps,identity,record);
      return unresolvedMemberEffects(current,await deps.readLifecycle(teamDirName));
    };
    if(record.status==="paused" && Object.keys(await runningPauseConflicts(identity.leadSessionId,state,lifecycle,deps)).length)
      throw new RuntimeControlError("当前暂停记录与活动会话不一致，请重新核对暂停",409);
    const leadName = (scoped ? state.members.find(m=>m.sessionId===identity.leadSessionId)?.name : state.members[0]?.name) ?? "";
    const memberErrors: Record<string, string> = {};
    const eligibleSessionIds: string[] = [];
    const startedSessionIds: string[] = [];
    for (const member of state.members) {
      if (!member.name || member.name === leadName) continue;
      const entry = lifecycle[member.name];
      const sessionId = (typeof entry?.sessionId === "string" ? entry.sessionId : "") || (member.sessionId ?? "");
      if (sessionId === identity.leadSessionId) continue;
      if (sessionId) eligibleSessionIds.push(sessionId);
      await verify();
      const unresolved=await readCurrentUnresolved();
      if(Object.keys(unresolved).length){Object.assign(memberErrors,unresolved);break;}
      try {
        if (!entry || (entry.status !== "parked" && entry.status !== "aborted")) {
          if (sessionId && (!entry || (entry.status !== "idle" && entry.status !== "running") || !await deps.probeAlive(sessionId))) {
            throw new Error(`成员「${member.name}」缺少可确认的活动会话`);
          }
          continue;
        }
        const beforeGeneration = entry.generation;
        let guard:Parameters<RuntimeControlDeps["ensureLive"]>[2];
        if(scoped) {
          if(!sessionId || entry.sessionId!==sessionId || typeof beforeGeneration!=="number" || !Number.isSafeInteger(beforeGeneration)){
            throw new Error("缺少已确认的成员会话或生命周期版本，未发出恢复");
          }
          const assertCurrent=async(actual:{sessionId?:string;generation:number;status:string;scopedReviveIntent?:unknown;scopedReviveIntentInvalid?:unknown})=>{
            await verify();
            const current=await deps.readTeamState(teamDirName);
            const matches=current?.members.filter(item=>item.name===member.name)??[];
            const recent=await deps.readLifecycle(teamDirName);
            if(!current)throw new RuntimeControlError("团队名册不可确认",409);
            // The trusted lifecycle guard receives its own exact persisted
            // write-ahead intent during this explicit revive. Exempt only
            // that identical admitted intent, never another/older hold.
            const intent=actual.scopedReviveIntent as {id?:unknown;sessionId?:unknown;admittedGeneration?:unknown}|undefined;
            const admitted=intent&&typeof intent==="object"&&!actual.scopedReviveIntentInvalid&&
              typeof intent.id==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(intent.id)&&
              intent.sessionId===sessionId&&intent.admittedGeneration===actual.generation&&actual.generation===beforeGeneration+1?
              {name:member.name,intent}:undefined;
            assertNoUnresolvedExceptAdmitted(current,recent,admitted);
            const life=recent[member.name];
            if(matches.length!==1 || matches[0].agentId!==member.agentId || matches[0].sessionId!==member.sessionId ||
              actual.sessionId!==sessionId || life?.sessionId!==actual.sessionId || life?.generation!==actual.generation || life?.status!==actual.status){
              throw new Error("成员身份或生命周期版本已变化，恢复结果待确认");
            }
          };
          guard={expectedSessionId:sessionId,expectedGeneration:beforeGeneration,expectedStatus:entry.status,assertCurrent};
          await assertCurrent({sessionId,generation:beforeGeneration,status:entry.status});
        }
        const live = await deps.ensureLive(state.rawName, member.name, guard);
        const current = (await deps.readLifecycle(teamDirName))[member.name];
        if (!live.sessionId || current?.sessionId !== live.sessionId
          || (scoped && live.sessionId!==sessionId)
          || (current.status !== "idle" && current.status !== "running")
          || (typeof beforeGeneration === "number" && !(typeof current.generation === "number" && current.generation > beforeGeneration))
          || !await deps.probeAlive(live.sessionId)) {
          throw new Error(`成员「${member.name}」复活回执未获会话运行时确认`);
        }
        if(guard)await guard.assertCurrent({sessionId:live.sessionId,generation:Number(current.generation),status:String(current.status)});
        startedSessionIds.push(live.sessionId);
      } catch (error) {
        memberErrors[sessionId || member.name] = error instanceof Error ? error.message : String(error);
      }
      await verify();
    }

    await verify();
    Object.assign(memberErrors,await readCurrentUnresolved());
    const now = Date.now();
    const next: RuntimeControlRecord = {
      schemaVersion: 1,
      teamName: state.rawName,
      leadSessionId: identity.leadSessionId,
      incarnationId: identity.incarnationId,
      revision: nextRevision(record),
      epoch: (record?.epoch ?? 0) + 1,
      status: Object.keys(memberErrors).length > 0 ? "partial" : "running",
      ownerId: `session:${identity.leadSessionId}`,
      updatedAt: now,
      ...(record?.pausedAt !== undefined ? { pausedAt: record.pausedAt } : {}),
      ...(Object.keys(memberErrors).length > 0
        ? {
            error: "部分成员未确认复活，请再恢复一次以收敛",
            memberErrors,
          }
        : {}),
      resume: {
        requestId,
        epoch: (record?.epoch ?? 0) + 1,
        createdAt: now,
        eligibleSessionIds,
        startedSessionIds,
      },
    };
    await writeRecordWithRetry(teamDir,next,async()=>{
      await verify();
      if(Object.keys(await readCurrentUnresolved()).some(key=>!Object.hasOwn(memberErrors,key)))
        throw new RuntimeControlError("恢复提交前发现待核对成员，结果未确认。",409);
    });
    const updated=await deps.readTeamState(teamDirName);
    if(!updated||updated.rawName!==state.rawName||updated.incarnationId!==state.incarnationId)
      throw new RuntimeControlError("恢复回执身份已变化，结果待核对。",409);
    return buildView(next,updated,await deps.readLifecycle(teamDirName),null,now);
  } finally {
    await release().catch(() => undefined);
  }
}

export interface UpdateMemberRuntimeOptions {
  agentId: string;
  sessionId?: string;
  providerId: string;
  modelId: string;
  effortLevel?: string;
  /** 乐观并发：客户端视图的 revision。提供时必须与 sidecar 当前一致（不符 409）。 */
  expectedRevision?: number;
}

/**
 * 更新成员运行时（cc-haha updateMemberRuntime 同款门禁，pi 适配）：
 * **只有 paused 能改**（cc-haha「Pause again before editing」）；身份 CAS；
 * 写 config.json（model/providerId/effortLevel，plan 独有成员补写进名册，复用
 * applyTeamMemberModelChanges 的名册口径）；revision++。
 */
export async function updateMemberRuntime(
  teamDirName: string,
  dirFor: (name: string) => string,
  deps: RuntimeControlDeps,
  identity: RuntimeControlIdentity,
  options: UpdateMemberRuntimeOptions,
): Promise<RuntimeControlView> {
  return enqueueTeamMutation(`team:${dirFor(teamDirName)}`, () =>
    updateMemberRuntimeInQueue(teamDirName, dirFor, deps, identity, options));
}

async function updateMemberRuntimeInQueue(
  teamDirName: string,
  dirFor: (name: string) => string,
  deps: RuntimeControlDeps,
  identity: RuntimeControlIdentity,
  options: UpdateMemberRuntimeOptions,
): Promise<RuntimeControlView> {
  const teamDir = dirFor(teamDirName);
  if (!await deps.readTeamState(teamDirName)) throw new RuntimeControlError("团队不存在", 404);

  const release = await lockfile.lock(join(teamDir, "runtime-control.json"), {
    lockfilePath: `${join(teamDir, "runtime-control.json")}.lock`,
    realpath: false,
    retries: { ...RUNTIME_CONTROL_LOCK_RETRIES },
  });
  try {
    const record = await readRecord(teamDir);
    const state = await deps.readTeamState(teamDirName);
    if (!state) throw new RuntimeControlError("团队不存在", 404);
    if (!state.rawName) throw new RuntimeControlError("团队配置缺少 name，无法定位生命周期实例", 400);
    await assertCurrentIdentity(teamDirName, state, deps, identity, record);
    if (!record || record.status !== "paused") {
      // paused 才可改（partial 也不行：cc-haha 同款——先再暂停一次收敛到 paused）。
      throw new RuntimeControlError("只有暂停状态可以修改成员运行时（先暂停团队）", 409);
    }

    if (options.expectedRevision !== undefined && options.expectedRevision !== record.revision) {
      throw new RuntimeControlError("团队运行时版本已变化，请刷新后重试", 409);
    }

    const target = state.members.find((member) => member.agentId === options.agentId);
    if (!target) throw new RuntimeControlError(`成员 ${options.agentId} 不在团队名册中`, 400);
    const lifecycle = await deps.readLifecycle(teamDirName);
    assertNoUnresolvedRuntimeMemberEffects(state,lifecycle);
    const verifyEdit=async()=>{
      const current=await deps.readTeamState(teamDirName);
      if(!current||current.rawName!==state.rawName)throw new RuntimeControlError("团队名册已变化，未确认运行时修改。",409);
      await assertCurrentIdentity(teamDirName,current,deps,identity,record);
      if(JSON.stringify(await readRecord(teamDir))!==JSON.stringify(record))
        throw new RuntimeControlError("团队运行时版本已变化，请刷新。",409);
      assertNoUnresolvedRuntimeMemberEffects(current,await deps.readLifecycle(teamDirName));
    };
    const entry = lifecycle[target.name];
    const memberSessionId = (typeof entry?.sessionId === "string" ? entry.sessionId : "") || (target.sessionId ?? "");
    if (options.sessionId && options.sessionId !== memberSessionId) {
      throw new RuntimeControlError(`成员「${target.name}」的会话已变化（期望 ${options.sessionId}，实际 ${memberSessionId || "无"}）`, 409);
    }

    if (memberSessionId && await deps.probeRunning(memberSessionId)) {
      throw new RuntimeControlError("成员会话仍在运行，不能修改运行时", 409);
    }
    // 写 config（锁内重读最新）：成员在 config 里直接改，plan 独有成员补写进名册
    // （与 applyTeamMemberModelChanges 的「阶段二」同口径，幂等由 agentId 命中保证）。
    // Already inside the team queue, so take only the config file lock.
    await verifyEdit();
    await withTeamConfigLock(teamDir, async (config) => {
      await verifyEdit();
      const rawMembers = config.members;
      if (!Array.isArray(rawMembers)) throw new Error("config.json 在保存成员运行时不可读，未写盘");
      let member = rawMembers.find(
        (item): item is Record<string, unknown> =>
          !!item && typeof item === "object" && (item as { agentId?: unknown }).agentId === options.agentId,
      );
      if (!member) {
        member = {
          agentId: options.agentId,
          name: target.name,
          joinedAt: typeof config.createdAt === "number" ? config.createdAt : 0,
          cwd: "",
        };
        rawMembers.push(member);
      }
      member.model = options.modelId;
      member.providerId = options.providerId;
      if (options.effortLevel) member.effortLevel = options.effortLevel;
      else delete member.effortLevel;
      return { value: undefined, next: config };
    }, "config.json 在保存成员运行时不可读，未写盘",verifyEdit);

    // B5：若同一团队目录存在运行中的 plan.json 且包含该成员，同步更新 plan.members 与
    // approvedSnapshot.members（标记 runtimeSource: "human"），防止重启/复活回滚旧模型。
    const planFile = join(teamDir, "plan.json");
    if (existsSync(planFile)) {
      let rawPlan: { planId?: unknown; state?: unknown } | null = null;
      try { rawPlan = JSON.parse(await readFile(planFile, "utf8")) as { planId?: unknown; state?: unknown }; }
      catch { rawPlan = null; }
      if (rawPlan && typeof rawPlan.planId === "string" && rawPlan.state === "running") {
        const { getTeamDir, readTeamPlan, setRunningMemberRuntime } = await import("./team-engine");
        if (resolve(teamDir) === resolve(getTeamDir(state.rawName))) {
          const plan = await readTeamPlan(state.rawName);
          if (plan?.state === "running" && plan.incarnationId === identity.incarnationId && plan.sessionId === identity.leadSessionId) {
            const byIdOrName = (m: { id: string; name: string }) => m.id === options.agentId || m.name === target.name;
            const planMatches = plan.members.filter(byIdOrName);
            const snapMatches = plan.approvedSnapshot?.members.filter(byIdOrName) ?? [];
            if (
              planMatches.length === 1
              && snapMatches.length === 1
              && planMatches[0].name === target.name
              && snapMatches[0].id === planMatches[0].id
              && snapMatches[0].name === target.name
            ) {
              await setRunningMemberRuntime(
                state.rawName,
                plan.planId,
                planMatches[0].id,
                {
                  providerId: options.providerId,
                  modelId: options.modelId,
                  ...(options.effortLevel ? { effortLevel: options.effortLevel } : {}),
                },
                undefined,
                {
                  incarnationId: identity.incarnationId,
                  sessionId: identity.leadSessionId,
                  memberName: target.name,
                  verify: verifyEdit,
                },
              );
            }
          }
        }
      }
    }

    const now = Date.now();
    const nextRecord: RuntimeControlRecord = {
      schemaVersion: 1,
      teamName: state.rawName,
      leadSessionId: identity.leadSessionId,
      incarnationId: identity.incarnationId,
      revision: nextRevision(record),
      epoch: record?.epoch ?? 0,
      status: record?.status ?? "running",
      ownerId: record?.ownerId ?? `session:${identity.leadSessionId}`,
      updatedAt: now,
      ...(record?.pausedAt !== undefined ? { pausedAt: record.pausedAt } : {}),
      ...(record?.resume ? { resume: record.resume } : {}),
    };
    await writeRecordWithRetry(teamDir,nextRecord,async()=>{
      try{await verifyEdit();}
      catch{throw new RuntimeControlError("成员设置可能已写入，但运行时核对失败，请刷新确认；未自动重试。",409);}
    });
    const updated = await deps.readTeamState(teamDirName);
    if (!updated) throw new RuntimeControlError("成员设置已写入，但无法读取最新团队状态", 500);
    return buildView(nextRecord, updated, await deps.readLifecycle(teamDirName), null, now);
  } finally {
    await release().catch(() => undefined);
  }
}

/** 生成新 requestId（route 用）。 */
export function newResumeRequestId(): string {
  return randomUUID();
}
