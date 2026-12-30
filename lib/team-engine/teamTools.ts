import { assignmentCustody } from "./assignmentCustody";
import { observeAssignmentCustody, persistedCustodyCurrent, type ObservedAssignmentCustody } from "./assignmentCustodyScope";
/**
 * 团队编排工具集（内部引擎 lib/team-engine）。
 *
 * 已根治缺陷：A1-A9、B1-B2、U1-U4，并补齐 worktree 隔离、团队级 team_stop、
 * 连续失败熔断提示与证据式 team_accept 防假交付。
 */
import { assertTeamExecutionAllowed } from "./teamExecutionGate";
import { constants, existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { assertNoUnresolvedTeamMemberEffects, captureMailboxDirectoryScope, captureOrdinaryMailboxScope, verifyOrdinaryMailboxScope, readScopedReviewerSession, verifyMailboxDirectoryScope, readScopedPersistedLifecycle, type MailboxDirectoryScope } from "./ordinaryMailboxScope";
import { hasApprovalAdmission } from "../agent-teams-plan-approval";
import { desktopApprovalRequestId } from "../agent-teams-plan";
import { getTeamPlanApprovalMode } from "../agent-teams-settings";
import { approvalRequestId } from "../agent-teams-unattended";
import { readUnattendedFile } from "../agent-teams-unattended-store";
import {
  Type,
  defineCompatTool,
  toolErrorResult,
  toolTextResult,
  type CompatApi,
  type CompatToolContext,
} from "./compat";
import {
  TEAM_LEAD_NAME,
  TEAM_LIMIT_PREFIX,
  getMaxGlobalWorkers,
  getMaxMembersPerTeam,
  isLifecyclePersisted,
} from "./constants";
import {
  deleteTeamDir,
  getTeamDir,
  getTeamDisplayName,
  listTeamNames,
  readMergedMemberNames,
  readTeamFileAsync,
  sanitizeName,
  upsertTeamMemberAsync,
  writeTeamFileAsync,
  type TeamFile,
} from "./teamHelpers";
import {
  TeamPlanError,
  approveTeamPlan,
  claimPlanLaunch,
  completePlanLaunch,
  ensureTeamDraft,
  failPlanLaunch,
  readTeamPlan,
  replaceTeamPlan,
  submitTeamPlan,
} from "./teamPlanStore";
import {
  completionDigest,
  dropLifecycle,
  getLifecycle,
  peekLifecycle,
  type TeamLifecycle,
  type MemberLifecycleEntry,
} from "./teamLifecycle";
import { dropBus, getBus, peekBus, type TeamBus } from "./teamBus";
import * as tickets from "./teamTickets";
import { isTerminalRunStatus, type MemberRunHandle, type MemberSpawnRequest, type TeamHost } from "./teamHost";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface SessionInfoSnapshot {
  sessionId?: string;
  providerId?: string;
  modelId?: string;
  cwd?: string;
}

export interface TeamRuntimeOptions {
  getSessionInfo?: () => SessionInfoSnapshot | undefined;
}

/**
 * A2 修复：统计全进程真正活跃的 worker 数（lifecycle status ∈ running|idle|queued），
 * 不再按 config 名册人数虚占配额。跨所有团队（config ∪ plan）。
 */
async function countActiveWorkers(excludeTeam?: string): Promise<number> {
  const excludedSlug = excludeTeam ? sanitizeName(excludeTeam) : null;
  let total = 0;
  for (const dirName of await listTeamNames()) {
    if (excludedSlug && sanitizeName(dirName) === excludedSlug) continue;
    try {
      const teamFile = await readTeamFileAsync(dirName);
      if (!teamFile) continue;
      const lifecycle = peekLifecycle(teamFile.name) ?? peekLifecycle(dirName);
      const memberNames = await readMergedMemberNames(dirName);
      const activeNames = new Set<string>();
      for (const memberName of memberNames) {
        if (memberName === TEAM_LEAD_NAME) continue;
        if (lifecycle) {
          const entry = await lifecycle.get(memberName);
          if (entry && (entry.status === "running" || entry.status === "idle" || entry.status === "queued" as string)) {
            activeNames.add(memberName);
          }
        }
      }
      total += activeNames.size;
    } catch {
      // 坏掉的团队目录不阻断其他团队
    }
  }
  return total;
}

async function checkSpawnLimits(teamName: string, requestedWorkerCount: number): Promise<string | null> {
  const perTeamLimit = getMaxMembersPerTeam();
  if (perTeamLimit > 0 && requestedWorkerCount > perTeamLimit) {
    return (
      `${TEAM_LIMIT_PREFIX}: per-team worker limit reached (${perTeamLimit}). `
      + `团队 "${teamName}" 本次要派发 ${requestedWorkerCount} 名成员，超过每团队上限 ${perTeamLimit}。`
      + `请拆成多个团队、减少成员数量，或在设置里调高 teamQuota.perTeamLimit（0=不限）。`
    );
  }
  const globalLimit = getMaxGlobalWorkers();
  if (globalLimit > 0) {
    const activeWorkers = await countActiveWorkers(teamName);
    if (activeWorkers + requestedWorkerCount > globalLimit) {
      return (
        `${TEAM_LIMIT_PREFIX}: global worker limit reached (${globalLimit}). `
        + `当前全进程已有 ${activeWorkers} 名活跃成员，再派发 ${requestedWorkerCount} 名会超过上限 ${globalLimit}。`
        + `请等待其他成员收工、先 team_stop/team_delete，或在设置里调高 teamQuota.globalLimit（0=不限）。`
      );
    }
  }
  return null;
}

export function resolveAgentName(captured: string | undefined): string | undefined {
  return captured ?? process.env.PI_AGENT_NAME;
}

export function resolveTeamContext(captured: string | undefined): string | undefined {
  return captured ?? process.env.PI_TEAM_NAME;
}

export interface TeamEnv {
  teamName: string;
  self: string;
  host: TeamHost;
  lifecycle: TeamLifecycle;
  bus: TeamBus;
  directory: Promise<MailboxDirectoryScope|null>;
  readTeam(): Promise<TeamFile | null>;
  memberNames(): Promise<string[]>;
}

export interface TeamRuntime {
  readonly host: TeamHost;
  envFor(teamName: string): TeamEnv;
  handleFinish(teamName: string, handle: MemberRunHandle, notify: string[], isCurrent?: () => boolean): Promise<void>;
  subscribeHostFinish(teamName: string): () => void;
  launchMember(request: MemberSpawnRequest & { teamName: string; agentName: string }, ctx?: CompatToolContext): Promise<{ handle: MemberRunHandle; adoptionError?: string }>;
  dispose(): void;
  getSessionInfo(ctx?: CompatToolContext): SessionInfoSnapshot;
  readonly agentName: string | undefined;
  readonly teamName: string | undefined;
}

export function createTeamRuntime(
  host: TeamHost,
  identity?: { agentName?: string; teamName?: string },
  options?: TeamRuntimeOptions,
): TeamRuntime {
  const capturedAgentName = identity?.agentName ?? process.env.PI_AGENT_NAME;
  const capturedTeamName = identity?.teamName ?? process.env.PI_TEAM_NAME;
  const envCache = new Map<string, TeamEnv>();
  const bindings = new Map<string, Binding>();
  const pendingStarts = new Map<string, Map<string, { receipt?: MemberRunHandle; ambiguous?: boolean }>>();
  let closed = false;

  type Binding = { lifecycle: TeamLifecycle; unsubscribe: () => void; directory: Promise<MailboxDirectoryScope|null> };
  const detach = (teamName: string, binding: Binding) => {
    if (bindings.get(teamName) !== binding) return;
    bindings.delete(teamName);
    pendingStarts.delete(teamName);
    if (envCache.get(teamName)?.lifecycle === binding.lifecycle) envCache.delete(teamName);
    try { binding.unsubscribe(); } catch { /* Detached token remains invalid. */ }
  };

  const bindFinish = (env: TeamEnv) => {
    const { teamName, lifecycle } = env;
    const old = bindings.get(teamName);
    if (old?.lifecycle === lifecycle) return;
    if (old) detach(teamName, old);
    // Pin the original on-disk incarnation when the completion listener is
    // registered, not when a late callback happens after directory reuse.
    const binding: Binding = { lifecycle, unsubscribe: () => {},
      directory:env.directory };
    const isCurrent = () => !closed && bindings.get(teamName) === binding && peekLifecycle(teamName) === lifecycle;
    const offHost = host.onFinish(handle => {
      if (!isCurrent()) return;
      // A zero-duration run can finish before start() returns and adoption
      // persists. Capture only scoped receipts for an active launch; no
      // speculative queue for unknown sessions or other teams.
      const pending = handle.teamName === teamName && handle.agentName
        ? pendingStarts.get(teamName)?.get(handle.agentName) : undefined;
      if (pending) {
        if (pending.receipt && pending.receipt !== handle) pending.ambiguous = true;
        else pending.receipt = handle;
        return;
      }
      void runtime.handleFinish(teamName, handle, [env.self], isCurrent).catch(() => {
        if (process.env.PI_TEAM_DEBUG) console.error("[team-engine] completion could not be recorded");
      });
    });
    const offDispose = lifecycle.onDispose(() => detach(teamName, binding));
    binding.unsubscribe = () => { try { offHost(); } finally { offDispose(); } };
    bindings.set(teamName, binding);
  };

  const envFor = (teamName: string): TeamEnv => {
    if (closed) throw new Error("团队会话已关闭。");
    const cached = envCache.get(teamName);
    if (cached && peekLifecycle(teamName) === cached.lifecycle && peekBus(teamName) === cached.bus) {
      bindFinish(cached);
      return cached;
    }
    const lifecycle = getLifecycle(teamName, host);
    const previousBinding=bindings.get(teamName);
    const env: TeamEnv = {
      directory:previousBinding?.lifecycle===lifecycle?previousBinding.directory:
        captureMailboxDirectoryScope(teamName,{observeRuntime:false}).catch(()=>null),
      teamName,
      self: resolveAgentName(capturedAgentName) || TEAM_LEAD_NAME,
      host,
      lifecycle,
      bus: null as unknown as TeamBus,
      readTeam: () => readTeamFileAsync(teamName),
      memberNames: () => readMergedMemberNames(teamName),
    };
    env.bus = getBus(teamName, {
      host: () => host,
      lifecycle: () => ({
        get: (name) => lifecycle.get(name),
        ensureLive: (name, opts) => lifecycle.ensureLive(name, opts),
        markIdle: (name) => lifecycle.markIdle(name),
      }),
      teamName: () => teamName,
      self: () => resolveAgentName(capturedAgentName) || TEAM_LEAD_NAME,
      members: env.memberNames,
    });
    envCache.set(teamName, env);
    bindFinish(env);
    return env;
  };

  const getSessionInfo = (ctx?: CompatToolContext): SessionInfoSnapshot => {
    const hostInfo = options?.getSessionInfo?.();
    return {
      sessionId: ctx?.sessionId || hostInfo?.sessionId || process.env.PI_SESSION_ID || "unknown-session",
      providerId: ctx?.model?.provider || hostInfo?.providerId || process.env.PI_PROVIDER_ID || "unknown",
      modelId: ctx?.model?.id || hostInfo?.modelId || process.env.PI_MODEL_ID || "unknown",
      cwd: ctx?.cwd || hostInfo?.cwd || process.cwd(),
    };
  };

  const runtime: TeamRuntime = {
    host,
    envFor,
    getSessionInfo,
    agentName: capturedAgentName,
    teamName: capturedTeamName,
    async handleFinish(teamName, handle, notify, isCurrent = () => !closed) {
      // Do not create or consult a retired cached environment for a late
      // host event. Host listeners may see sessions outside this team.
      if (!isCurrent() || handle.settlementUnconfirmed || (handle.teamName !== undefined && handle.teamName !== teamName)) return;
      const lifecycle = peekLifecycle(teamName);
      const bus = peekBus(teamName);
      const binding=bindings.get(teamName);
      const directory=await binding?.directory;
      if(!lifecycle||!bus||!binding||binding.lifecycle!==lifecycle||!directory)return;
      try{await stableCompletionRead(()=>verifyMailboxDirectoryScope(directory,false));}catch{return;}
      const matches = [];
      for (const name of await readMergedMemberNames(teamName)) {
        const entry = await lifecycle.get(name);
        if (entry?.sessionId === handle.sessionId && (handle.agentName === undefined || handle.agentName === name) &&
            !(entry.sessionFile && handle.sessionFile && entry.sessionFile !== handle.sessionFile)) {
          matches.push(entry);
        }
      }
      // A unique current session membership is evidence; names alone are
      // not. Reject obsolete registry incarnations and ambiguous members.
      const [member] = matches;
      if (!isCurrent() || matches.length !== 1 || !member ||
          peekLifecycle(teamName) !== lifecycle || peekBus(teamName) !== bus) return;
      let scope;
      try{scope=await stableCompletionRead(()=>captureOrdinaryMailboxScope(directory,member.name));}catch{return;}
      const stillBound=async()=>{
        if(!isCurrent()||bindings.get(teamName)!==binding||peekLifecycle(teamName)!==lifecycle||peekBus(teamName)!==bus)
          throw Error("Completion scope changed");
        await stableCompletionRead(()=>verifyOrdinaryMailboxScope(scope,false));
      };
      const beforeCommit=async()=>{
        await stillBound();
        const current=await lifecycle.get(member.name);
        if(!current||current.sessionId!==member.sessionId||current.executionId!==member.executionId||
          current.generation!==member.generation||current.sessionFile!==member.sessionFile||await lifecycle.hasReadFailure())
          throw Error("Completion owner changed");
        // #persist replaces the whole snapshot. Do not overwrite a durable
        // sibling registration that changed outside this stale cache.
        await stableCompletionRead(()=>assertPersistedFinishSnapshot(directory,lifecycle));
        await stillBound();
      };
      let finished:MemberLifecycleEntry|undefined;
      try{
        // onRunFinished serializes this exact validation with the same
        // lifecycle writer, both before mutation and before atomic rename.
        // An eager snapshot comparison outside that queue can see a sibling
        // member's in-flight atomic write and lose this valid completion.
        await stillBound();
        finished=await lifecycle.onRunFinished(member.name,handle,member.generation,beforeCommit);
        await stillBound();
      }catch{return;}
      if (!finished || (await lifecycle.get(member.name))?.generation !== finished.generation ||
          !isCurrent() || peekLifecycle(teamName) !== lifecycle || peekBus(teamName) !== bus) return;
      const from = member.name;
      for (const who of notify) {
        if (who && who !== from) bus.recordReply(from, who);
      }
      // A failed/aborted run may retain partial output. A nonempty
      // result is not itself evidence of successful completion.
      const terminalSummary = handle.status === "completed"
        ? `成员 ${from} 已完成。`
        : handle.status === "failed"
          ? `成员 ${from} 失败：${handle.error ?? "未知错误"}`
          : `成员 ${from} 已结束（${handle.status}）。`;
      const body = handle.result
        ? `${terminalSummary}\n\n${handle.status === "completed" ? "" : "部分产出（不代表成功）：\n"}${handle.result}`
        : terminalSummary;
      // The lifecycle receipt is already committed. Publish completion
      // evidence before resolving a waiting tool: a caller must not observe
      // its result ahead of the corresponding bus completion event now that
      // waiter delivery has an asynchronous scope gate.
      try{await stillBound();}catch{return;}
      await bus.notifyFinished(handle, notify);
      for(const who of notify){
        try{await stillBound();}catch{return;}
        await bus.deliverSyntheticReply(who, from, body);
      }
    },
    subscribeHostFinish(teamName) {
      envFor(teamName);
      const binding = bindings.get(teamName);
      return () => { if (binding) detach(teamName, binding); };
    },
    async launchMember(request, ctx) {
      const { teamName, agentName } = request;
      const env = envFor(teamName);
      let starts = pendingStarts.get(teamName);
      if (!starts) pendingStarts.set(teamName, starts = new Map());
      if (starts.has(agentName)) throw new Error("成员正在派发，不能重复启动。");
      const pending: { receipt?: MemberRunHandle; ambiguous?: boolean } = {};
      starts.set(agentName, pending);
      const binding = bindings.get(teamName);
      const current = () => !closed && peekLifecycle(teamName) === env.lifecycle && bindings.get(teamName) === binding;
      const clear = () => {
        if (starts.get(agentName) === pending) starts.delete(agentName);
        if (!starts.size && pendingStarts.get(teamName) === starts) pendingStarts.delete(teamName);
      };
      try {
        await assertTeamExecutionAllowed(teamName,"start",{name:agentName});
        const roster=await env.readTeam();
        if(!roster||roster.members.some(member=>member.name.toLowerCase()===agentName.toLowerCase()&&
          Object.hasOwn(member,"scopedStartIntent")))throw Error("成员启动结果待人工核对，未发起另一会话。");
        if(!current())throw new Error("团队已关闭或被替换，未发出派发。");
        const handle = await host.start(request, ctx);
        if (!current()) throw new Error("团队已关闭或被替换，未登记过期派发。");
        if(!handle.sessionId||(handle.teamName!==undefined&&handle.teamName!==teamName)||
            (handle.agentName!==undefined&&handle.agentName!==agentName))
          throw Error("宿主启动会话归属不匹配，派发待人工核对。");
        let adoptionError: string | undefined;
        try {
          // An admitted host run is not idle. Keep its slot active until
          // exact completion evidence is committed (including queued and
          // interrupted/unconfirmed host projections). Only an actual
          // idle/parked legacy response uses the original idle adoption.
          const active=handle.status!=="idle"&&handle.status!=="parked"||handle.settlementUnconfirmed===true;
          await env.lifecycle.adopt(agentName, { sessionId: handle.sessionId, sessionFile: handle.sessionFile, executionId: handle.executionId,
            ...(active?{initialStatus:"running" as const}:{}) });
        } catch (error) {
          adoptionError = errorMessage(error);
        }
        if (!current()) throw new Error("团队已关闭或被替换，未登记过期派发。");
        if (adoptionError) return { handle, adoptionError };
        // The start response itself can already carry genuine terminal
        // evidence. A callback is optional when it agrees with that exact
        // execution; do not infer a terminal from an unconfirmed projection.
        const receipt = pending.receipt ?? (isTerminalRunStatus(handle.status)&&!handle.settlementUnconfirmed?handle:undefined);
        clear();
        if (receipt && !pending.ambiguous && receipt.sessionId === handle.sessionId &&
            receipt.executionId === handle.executionId &&
            (receipt.sessionFile === undefined || handle.sessionFile === undefined || receipt.sessionFile === handle.sessionFile)) {
          // Adoption has committed the exact returned session. Only then
          // release the buffered, real host receipt; never infer one from get().
          await runtime.handleFinish(teamName, receipt, [env.self], current).catch(() => {
            if (process.env.PI_TEAM_DEBUG) console.error("[team-engine] early completion could not be recorded");
          });
        }
        return { handle };
      } finally {
        clear();
      }
    },
    dispose() {
      closed = true;
      for (const [teamName, binding] of bindings) detach(teamName, binding);
      envCache.clear();
      pendingStarts.clear();
    },
  };
  return runtime;
}

/** Sibling roster registrations atomically rename config while other
 * workers finish. Retry only a transient, interrupted read, never a
 * changed identity, malformed record, host effect, or terminal write. */
async function stableCompletionRead<T>(read:()=>Promise<T>):Promise<T>{
  for(let attempt=0;;attempt++){
    try{return await read();}catch(error){
      if(!(error instanceof Error)||error.message!=="Team metadata changed"||attempt>=6)throw error;
      await new Promise(resolve=>setTimeout(resolve,Math.min(2**attempt,16)));
    }
  }
}

async function assertPersistedFinishSnapshot(directory:MailboxDirectoryScope,lifecycle:TeamLifecycle):Promise<void>{
  if(!isLifecyclePersisted())return;
  const durable=await readScopedPersistedLifecycle(directory);
  const members=await lifecycle.list();
  if(!durable||Object.keys(durable).length!==members.length)throw Error("Completion snapshot unavailable");
  for(const current of members){
    const raw=durable[current.name];
    if(!raw||typeof raw!=="object"||Array.isArray(raw))throw Error("Completion registration unavailable");
    const observed=raw as Partial<MemberLifecycleEntry>;
    // Compare actual persisted identity, lifecycle, and evidence for all
    // roster rows, ignoring only optional historic default representation.
    if((observed.name??current.name)!==current.name||(observed.status??"idle")!==current.status||
      (observed.generation??0)!==current.generation||(observed.updatedAt??0)!==current.updatedAt||
      observed.sessionId!==current.sessionId||observed.sessionFile!==current.sessionFile||
      observed.executionId!==current.executionId||observed.parkedAt!==current.parkedAt||
      observed.lastError!==current.lastError||(observed.consecutiveFailures??0)!==(current.consecutiveFailures??0)||
      (observed.circuitBroken??false)!==(current.circuitBroken??false)||
      observed.completionEvidenceInvalid!==current.completionEvidenceInvalid||
      observed.scopedReviveIntentInvalid!==current.scopedReviveIntentInvalid||
      !isDeepStrictEqual(observed.completionReceipt,current.completionReceipt)||
      !isDeepStrictEqual(observed.scopedReviveIntent,current.scopedReviveIntent))
      throw Error("Completion snapshot changed");
  }
}

function requireTeamLead(runtime: TeamRuntime): string | null {
  const name = resolveAgentName(runtime.agentName);
  if (name && name !== TEAM_LEAD_NAME) {
    return (
      `团队级操作仅限 team-lead：当前身份是 "${name}"。`
      + `需要更多人力请用 team_message 请求 lead。`
    );
  }
  return null;
}

/** Pin the actual team-tool caller to its roster, session and observed
 * lifecycle generation. Read-only discovery uses the legacy projection. */
async function captureTicketActor(runtime: TeamRuntime, teamName: string, self: string, ctx?: CompatToolContext) {
  if (runtime.teamName && runtime.teamName !== teamName) throw new Error("当前会话不属于该团队。");
  const sessionId = runtime.getSessionInfo(ctx).sessionId;
  if (!sessionId || sessionId === "unknown-session") throw new Error("当前会话身份未确认。");
  const directory = await captureMailboxDirectoryScope(teamName);
  if (self === TEAM_LEAD_NAME) {
    const guard = async () => {
      if (await readScopedReviewerSession(directory) !== sessionId || runtime.getSessionInfo(ctx).sessionId !== sessionId) {
        throw new Error("负责人身份已变化，工单写入待确认。");
      }
    };
    await guard();
    return {guard, custody:undefined};
  }
  if (runtime.teamName !== teamName || !(await readMergedMemberNames(teamName)).includes(self)) {
    throw new Error("成员归属未确认。");
  }
  const scope = await captureOrdinaryMailboxScope(directory, self);
  const env = runtime.envFor(teamName);
  const original = await env.lifecycle.get(self);
  const guard = async () => {
    await verifyOrdinaryMailboxScope(scope, false);
    const current = await env.lifecycle.get(self);
    if (!original || original.sessionId !== sessionId || !current || current.sessionId !== sessionId ||
        !["running", "idle"].includes(current.status) || current.generation !== original.generation ||
        current.executionId !== original.executionId || current.sessionFile !== original.sessionFile ||
        peekLifecycle(teamName) !== env.lifecycle || await env.lifecycle.hasReadFailure() ||
        !await persistedCustodyCurrent(scope,current) || runtime.getSessionInfo(ctx).sessionId !== sessionId) {
      throw new Error("成员会话或代际已变化，工单写入待确认。");
    }
  };
  await guard();
  return {guard,custody:assignmentCustody(scope,original)};
}

function formatReceipt(receipt: {
  to: string;
  outcome: string;
  error?: string;
  targets?: Array<{ to: string; outcome: string; error?: string }>;
}): string {
  const label: Record<string, string> = {
    injected: "已投递给正在等待的收件人",
    woken: "已入队，将在合并窗口内唤醒收件人",
    revived: "收件人此前挂起/被杀，已复活并触发投递唤醒",
    buffered: "已落盘，等收件人恢复后取用",
    failed: "投递失败",
  };
  if (receipt.targets) {
    const lines = receipt.targets.map(
      (target) => `  - ${target.to}: ${label[target.outcome] ?? target.outcome}${target.error ? `（${target.error}）` : ""}`,
    );
    return `群发 ${receipt.to}：${label[receipt.outcome] ?? receipt.outcome}${lines.length ? `\n${lines.join("\n")}` : ""}`;
  }
  return `${receipt.to}：${label[receipt.outcome] ?? receipt.outcome}${receipt.error ? `（${receipt.error}）` : ""}`;
}

function summarizeLaunchReceipt(handle:MemberRunHandle):string{
  if(handle.settlementUnconfirmed)return "；宿主结果未确认";
  if(handle.status==="failed")return "；宿主返回失败（并非任务成功）";
  if(handle.status==="aborted")return "；宿主返回中止（并非任务成功）";
  if(handle.status==="completed")return "；宿主返回完成（仍需核对结果或验收）";
  return "";
}

function spawnModelFromRuntime(runtime: { providerId?: string; modelId?: string }): string | undefined {
  const modelId = runtime.modelId?.trim();
  if (!modelId || modelId === "unknown") return undefined;
  const providerId = runtime.providerId?.trim();
  if (modelId.includes("/")) return modelId;
  if (!providerId || providerId === "unknown") return undefined;
  return `${providerId}/${modelId}`;
}

export function registerTeamTools(compat: CompatApi, runtime: TeamRuntime): void {
  const host = runtime.host;

  // --- team_create -------------------------------------------------------
  compat.registerTool(defineCompatTool({
    name: "team_create",
    label: "创建团队",
    description:
      "创建一个新的 agent 团队并登记初始成员，随后按 spawn 参数决定是否立刻派发成员。"
      + "返回每个成员的派发回执。\n\n"
      + "硬性约定（团队协作契约）：\n"
      + "1. 共享文件只能有唯一的 integration owner：任何时刻对同一份共享文件的写入只允许一个成员负责，其余成员通过 team_message 请该 owner 代改。\n"
      + "2. 每个任务在实现阶段跳过全量 build/lint/test，全部任务完成前由 team-lead 统一验证。\n"
      + "3. siblings（同级成员）之间只在「解除阻塞」时通信，不做闲聊。\n"
      + "4. 若成员需要并发改代码，建议传 isolation=\"worktree\" 为其隔离工作树。",
    parameters: Type.Object({
      team_name: Type.String({ description: "新团队名称（建议路径安全 ASCII 标识符，人类可读名放 description）" }),
      description: Type.Optional(Type.String({ description: "这个团队在做什么" })),
      spawn: Type.Optional(Type.Boolean({ description: "是否在创建后立刻派发成员（默认 true；受桌面审批模式设置控制）" })),
      members: Type.Array(
        Type.Object({
          name: Type.String({ description: "成员名（字母、数字、_ 或 -；\"team-lead\" 为保留名）" }),
          prompt: Type.String({ description: "给该成员的完整任务指令" }),
          agent_type: Type.Optional(Type.String({ description: "Agent 类型预设（如 general-purpose）" })),
          model: Type.Optional(Type.String({ description: "可选的 provider/modelId 覆盖" })),
          effort_level: Type.Optional(Type.String({ description: "可选思考级别" })),
          isolation: Type.Optional(Type.Union([Type.Literal("worktree")], { description: "可选隔离模式：worktree" })),
        }),
        { description: "初始团队成员" },
      ),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const denial = requireTeamLead(runtime);
      if (denial) return toolErrorResult(denial);
      const now = Date.now();
      const name = params.team_name;
      try {
        // A7: 同时检查有效 config 与目录 slug 碰撞，给出清晰可操作提示。
        const existing = await readTeamFileAsync(name);
        if (existing) {
          return toolErrorResult(`团队 "${name}"（目录 ${sanitizeName(name)}）已存在；要改成员请用团队计划，或先 team_delete。`);
        }
        const teamDir = getTeamDir(name);
        if (existsSync(teamDir)) {
          const slug = sanitizeName(name);
          const display = (await getTeamDisplayName(name)) ?? slug;
          return toolErrorResult(
            `目录名 "${slug}" 已存在（现有团队「${display}」；中文/符号名会被压成同一串短横线）。`
            + `请改用唯一的 ASCII team_name（字母、数字、短横线），中文显示名写进 description。`,
          );
        }

        const sessionInfo = runtime.getSessionInfo(ctx as CompatToolContext);
        const leadCwd = sessionInfo.cwd || process.cwd();
        const teamFile: TeamFile = {
          name,
          description: params.description,
          createdAt: now,
          leadAgentId: TEAM_LEAD_NAME,
          leadSessionId: sessionInfo.sessionId || "unknown-session",
          members: [
            { agentId: `lead-${now}`, name: TEAM_LEAD_NAME, joinedAt: now, cwd: leadCwd, subscriptions: [] },
            ...params.members.map((member, index) => ({
              agentId: `${member.name}-${now}-${index}`,
              name: member.name,
              agentType: member.agent_type || "general-purpose",
              prompt: member.prompt,
              model: member.model,
              ...(member.effort_level ? { effortLevel: member.effort_level } : {}),
              ...(member.isolation ? { isolation: member.isolation } : {}),
              joinedAt: now,
              cwd: leadCwd,
              subscriptions: [] as string[],
            })),
          ],
        };
        await writeTeamFileAsync(name, teamFile);

        runtime.envFor(name);
        const spawn = params.spawn !== false;
        const lines: string[] = [`团队 "${name}" 已创建，含 ${teamFile.members.length} 名成员（含 team-lead）。`];
        if (!spawn) {
          lines.push("未派发成员（spawn=false）。用 team_plan 提交计划，或在计划获批后派发。");
          return toolTextResult(lines.join("\n"));
        }

        const limitError = await checkSpawnLimits(name, params.members.length);
        if (limitError) {
          return toolErrorResult(`${limitError}\n团队 "${name}" 已创建但未派发任何成员。`);
        }

        for (const member of params.members) {
          try {
            const { handle, adoptionError } = await runtime.launchMember(
              {
                name: member.name,
                profile: member.agent_type || "general-purpose",
                task: member.prompt,
                description: `${name}/${member.name}`,
                teamName: name,
                agentName: member.name,
                ...(member.model ? { model: member.model } : {}),
                ...(member.effort_level ? { thinking: member.effort_level } : {}),
                ...(member.isolation ? { isolation: member.isolation } : {}),
                runInBackground: true,
              },
              ctx as CompatToolContext,
            );
            if (adoptionError) throw new Error(adoptionError);
            lines.push(`  - ${member.name}: 已登记派发（会话 ${handle.sessionId}）${summarizeLaunchReceipt(handle)}`);
          } catch (error) {
            lines.push(`  - ${member.name}: 派发失败（${errorMessage(error)}）`);
          }
        }
        if (signal?.aborted) lines.push("（注意：调用已中止，部分成员可能未派发。）");
        return toolTextResult(lines.join("\n"));
      } catch (error) {
        return toolErrorResult(`创建团队失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_plan ---------------------------------------------------------
  compat.registerTool(defineCompatTool({
    name: "team_plan",
    label: "团队计划",
    description:
      "管理团队计划：get 读取 / submit 提交完整提案等待用户审批 / update 更新字段 / "
      + "approve 记录用户批准并进入待派发 / launch 派发已批准计划的成员（并同步写回 config.json）。\n"
      + "提交前必须满足：每个任务有且仅有一个 owner；每个成员至少被分到一个任务；任务依赖无环。",
    parameters: Type.Object({
      operation: Type.Union([
        Type.Literal("get"),
        Type.Literal("submit"),
        Type.Literal("update"),
        Type.Literal("approve"),
        Type.Literal("launch"),
      ]),
      request_id: Type.Optional(Type.String({
        description: "approve 必需：本次批准的幂等键。",
      })),
      team_name: Type.Optional(Type.String({ description: "团队名；缺省用当前团队上下文" })),
      plan: Type.Optional(
        Type.Object({
          members: Type.Optional(Type.Array(Type.Object({
            id: Type.String(),
            name: Type.String(),
            agent_type: Type.String(),
            prompt: Type.String(),
            provider_id: Type.String(),
            model_id: Type.String(),
            effort_level: Type.Optional(Type.String()),
            isolation: Type.Optional(Type.Union([Type.Literal("worktree")])),
            reason: Type.Optional(Type.String()),
          }))),
          tasks: Type.Optional(Type.Array(Type.Object({
            id: Type.String(),
            subject: Type.String(),
            description: Type.Optional(Type.String()),
            owner_id: Type.Optional(Type.String()),
            dependencies: Type.Optional(Type.Array(Type.String())),
          }))),
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const denial = requireTeamLead(runtime);
      if (denial) return toolErrorResult(denial);
      try {
        const teamName = params.team_name || resolveTeamContext(runtime.teamName);
        if (!teamName) throw new Error("未指定团队名，且当前会话没有团队上下文（PI_TEAM_NAME）。");
        const team = await readTeamFileAsync(teamName);
        if (!team) throw new Error(`团队 "${teamName}" 不存在。`);

        const sessionInfo = runtime.getSessionInfo(ctx as CompatToolContext);
        const sessionId =
          team.leadSessionId && team.leadSessionId !== "unknown-session"
            ? sessionInfo.sessionId || team.leadSessionId
            : (team.leadSessionId || sessionInfo.sessionId || "unknown-session");

        if (params.operation !== "get" && team.leadSessionId && team.leadSessionId !== "unknown-session"
          && team.leadSessionId !== sessionInfo.sessionId) {
          return toolErrorResult("当前会话不是该团队负责人。");
        }
        if (params.operation === "get") {
          const plan = await readTeamPlan(teamName);
          if (!plan) return toolTextResult(`团队 "${teamName}" 尚无计划。`);
          return toolTextResult(JSON.stringify({
            state: plan.state,
            revision: plan.revision,
            members: plan.members.map((member) => ({
              id: member.id,
              name: member.name,
              model: spawnModelFromRuntime(member.runtime),
              ...(member.isolation ? { isolation: member.isolation } : {}),
            })),
            tasks: plan.tasks,
          }, null, 2));
        }

        const leaderRuntime = {
          providerId: sessionInfo.providerId || "unknown",
          modelId: sessionInfo.modelId || "unknown",
        };
        const toMembers = (members: NonNullable<NonNullable<typeof params.plan>["members"]>) =>
          members.map((member) => ({
            id: member.id,
            name: member.name,
            agentType: member.agent_type,
            prompt: member.prompt,
            runtime: {
              providerId: member.provider_id,
              modelId: member.model_id,
              ...(member.effort_level ? { effortLevel: member.effort_level } : {}),
            },
            ...(member.isolation ? { isolation: member.isolation } : {}),
            ...(member.reason ? { reason: member.reason } : {}),
          }));
        const toTasks = (tasks: NonNullable<NonNullable<typeof params.plan>["tasks"]>) =>
          tasks.map((task) => ({
            id: task.id,
            subject: task.subject,
            ...(task.description ? { description: task.description } : {}),
            ...(task.owner_id ? { ownerId: task.owner_id } : {}),
            dependencies: task.dependencies || [],
          }));

        if (params.operation === "submit") {
          const draft = await ensureTeamDraft(teamName, sessionId, leaderRuntime, {
            workDir: sessionInfo.cwd || process.cwd(),
          });
          const next = await submitTeamPlan(
            teamName,
            { planId: draft.planId, sessionId: draft.sessionId, incarnationId: draft.incarnationId, expectedRevision: draft.revision },
            { members: toMembers(params.plan?.members || []), tasks: toTasks(params.plan?.tasks || []) },
          );
          return toolTextResult(
            `计划已提交审批（revision ${next.revision}，state ${next.state}）。请在团队面板中等待用户批准。`,
            { planId: next.planId, revision: next.revision, state: next.state },
          );
        }

        if (params.operation === "approve") {
          const requestId = params.request_id?.trim();
          if (!requestId) return toolErrorResult("approve 需要 request_id（幂等键）。");
          const current = await readTeamPlan(teamName);
          if (!current) return toolErrorResult(`团队 "${teamName}" 尚无计划；请先 submit。`);
          const identity = { planId: current.planId, sessionId: current.sessionId, incarnationId: current.incarnationId, expectedRevision: current.revision };
          // A deterministic request id is not authorization. A desktop approval
          // must correspond to the admitted reviewed version and actual lead.
          // Preserve separately configured autonomous mode.
          if (getTeamPlanApprovalMode() === "review" || requestId.startsWith("desktop-approve-") || requestId.startsWith("unattended-")) {
            const reviewedRevision = current.approvedSnapshot?.requestId === requestId
              ? current.approvedSnapshot.revision : current.revision;
            const review = { ...identity, expectedRevision: reviewedRevision };
            const reviewed = { planId: current.planId, revision: reviewedRevision };
            let authorized = Boolean(sessionInfo.sessionId && requestId === desktopApprovalRequestId(reviewed)
              && await hasApprovalAdmission(teamName, review, sessionInfo.sessionId, requestId));
            // The existing timed-fallback path has its own durable admission
            // and explicit policy. Do not grant it based on request-id text alone.
            // Legacy placeholder lead is deliberately not trusted for automatic approval.
            if (!authorized && requestId === approvalRequestId(reviewed)
              && sessionInfo.sessionId && current.sessionId === sessionInfo.sessionId && team.leadSessionId === sessionInfo.sessionId) {
              try {
                const fallback = readUnattendedFile(undefined, { strict: true });
                authorized = fallback.config.enabled && fallback.state.approvalNudges[current.planId] === reviewedRevision;
              } catch { /* corrupted or inaccessible authorization is not approval */ }
            }
            if (!authorized) {
              return toolErrorResult("没有与当前计划版本及负责人匹配的批准记录，请等待用户确认。");
            }
          }
          const { plan: next, committed } = await approveTeamPlan(
            teamName,
            identity,
            requestId,
            current,
          );
          // A8 修复：结构化 details 显式区分 committed 与 alreadyApplied。
          const details = {
            planId: next.planId,
            revision: next.revision,
            state: next.state,
            requestId,
            committed,
            alreadyApplied: !committed,
          };
          if (!committed) {
            return toolTextResult(
              `该批准已记录过（request_id ${requestId}），未重复提交。当前 state ${next.state}，launch ${next.launch?.status ?? "无"}。`,
              details,
            );
          }
          return toolTextResult(
            `计划已批准（revision ${next.revision}，state ${next.state}，launch ${next.launch?.status}）。`
            + `用 team_plan { operation: "launch" } 派发这 ${next.approvedSnapshot?.members.length ?? 0} 名成员。`,
            details,
          );
        }

        if (params.operation === "launch") {
          const claimed = await claimPlanLaunch(teamName);
          if (!claimed) {
            const existing = await readTeamPlan(teamName);
            const state = existing?.state ?? "无计划";
            const status = existing?.launch?.status ?? "无";
            return toolTextResult(
              `没有待派发的计划（state ${state}，launch ${status}）。可能已经派发过，或计划还没被 approve。`,
            );
          }

          const { members } = claimed;
          const limitError = await checkSpawnLimits(teamName, members.length);
          if (limitError) {
            await failPlanLaunch(teamName, limitError);
            return toolErrorResult(`${limitError}\n计划已标记 launch_failed。`);
          }

          const memberIds: Record<string, string> = {};
          const lines: string[] = [`开始派发计划成员（共 ${members.length} 名）：`];
          // The plan is already claimed once. Start independent workers in
          // bounded parallel slots; a slow host receipt must not prevent the
          // other approved members from starting. Lifecycle and config writes
          // retain their existing serialized commit paths.
          const summaries = new Array<string>(members.length);
          let cursor=0;
          const launchNext=async()=>{
            while(cursor<members.length){
              const index=cursor++;
              const member=members[index]!;
              if(_signal?.aborted){
                summaries[index]=`  - ${member.name}: 调用中止，未发起派发`;
                continue;
              }
              try {
                const spawnModel = spawnModelFromRuntime(member.runtime);
                const { handle, adoptionError } = await runtime.launchMember(
                  {
                    name: member.name,
                    profile: member.agentType || "general-purpose",
                    task: member.prompt,
                    description: `${teamName}/${member.name}`,
                    ...(spawnModel ? { model: spawnModel } : {}),
                    ...(member.runtime?.effortLevel ? { thinking: member.runtime.effortLevel } : {}),
                    ...(member.isolation ? { isolation: member.isolation } : {}),
                    teamName,
                    agentName: member.name,
                    runInBackground: true,
                  },
                  ctx as CompatToolContext,
                );
                if(adoptionError)throw Error(`已返回会话但生命周期登记未确认：${adoptionError}`);
                // B2 修复：launch 后同步把成员写进 config.json 名册，工具侧与 UI 侧保持同一名册。
                await upsertTeamMemberAsync(teamName, {
                  agentId: member.id,
                  name: member.name,
                  agentType: member.agentType || "general-purpose",
                  providerId: member.runtime.providerId,
                  model: member.runtime.modelId,
                  ...(member.runtime.effortLevel ? { effortLevel: member.runtime.effortLevel } : {}),
                  ...(member.isolation ? { isolation: member.isolation } : {}),
                  planMemberId: member.id,
                  prompt: member.prompt,
                  sessionId: handle.sessionId,
                  isActive: true,
                });
                memberIds[member.name] = handle.sessionId;
                summaries[index]=`  - ${member.name}: 已登记派发（会话 ${handle.sessionId}）${summarizeLaunchReceipt(handle)}${member.isolation ? " [worktree]" : ""}`;
              } catch (error) {
                summaries[index]=`  - ${member.name}: 派发未确认（${errorMessage(error)}），不会自动重试`;
              }
            }
          };
          await Promise.all(Array.from({length:Math.min(6,members.length)},()=>launchNext()));
          lines.push(...summaries);

          const ok = Object.keys(memberIds).length;
          if (ok === 0) {
            await failPlanLaunch(teamName, "没有成员派发获得确认");
            return toolErrorResult(`${lines.join("\n")}\n计划已标记 launch_failed。`);
          }
          const next = await completePlanLaunch(teamName, memberIds);
          if(!next)return toolErrorResult(`${lines.join("\n")}\n已有 ${ok}/${members.length} 名成员登记，但计划写回未确认，请人工核对；不自动重试。`);
          lines.push(`派发登记：${ok}/${members.length} 已确认，计划 state ${next.state}；登记不代表任务成功。`);
          return toolTextResult(lines.join("\n"));
        }

        const plan = await readTeamPlan(teamName);
        if (!plan) return toolErrorResult(`团队 "${teamName}" 尚无计划；请先 submit。`);
        const patch: Record<string, unknown> = {};
        if (params.plan?.members) patch.members = toMembers(params.plan.members);
        if (params.plan?.tasks) patch.tasks = toTasks(params.plan.tasks);
        const next = await replaceTeamPlan(
          teamName,
          { planId: plan.planId, sessionId: plan.sessionId, incarnationId: plan.incarnationId, expectedRevision: plan.revision },
          patch,
        );
        return toolTextResult(`计划已更新（revision ${next.revision}，state ${next.state}）。`);
      } catch (error) {
        if (error instanceof TeamPlanError) return toolErrorResult(error.message);
        return toolErrorResult(`team_plan 失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_stop (A6 新增：团队级停止) -----------------------------------
  compat.registerTool(defineCompatTool({
    name: "team_stop",
    label: "停止团队",
    description:
      "停止整个团队的所有成员（逐成员 release，保留会话文件，日后可复活）。若有成员停止失败会如实回报，绝不假报成功。",
    parameters: Type.Object({
      team_name: Type.Optional(Type.String({ description: "团队名；缺省用当前团队上下文" })),
    }),
    async execute(_id, params) {
      const denial = requireTeamLead(runtime);
      if (denial) return toolErrorResult(denial);
      try {
        const name = params.team_name || resolveTeamContext(runtime.teamName);
        if (!name) throw new Error("未指定团队名，且当前会话没有团队上下文。");
        const team = await readTeamFileAsync(name);
        if (!team) return toolErrorResult(`团队 "${name}" 不存在。`);
        const scope=await captureMailboxDirectoryScope(team.name,{observeRuntime:false});
        const assertCurrent=()=>assertNoUnresolvedTeamMemberEffects(scope);
        await assertCurrent();
        const env = runtime.envFor(name);
        const memberNames = (await readMergedMemberNames(name)).filter((m) => m !== TEAM_LEAD_NAME);
        const lines: string[] = [];
        const failed: Array<{ name: string; error: string }> = [];
        for (const memberName of memberNames) {
          await assertCurrent();
          const result = await env.lifecycle.release(memberName, { tombstone: false,assertBeforeStop:assertCurrent });
          await assertCurrent();
          if (result.stopError) {
            failed.push({ name: memberName, error: result.stopError });
            lines.push(`  - ${memberName}: 停止失败（${result.stopError}）`);
          } else {
            lines.push(`  - ${memberName}: 已停止（parked）`);
          }
        }
        const summary = `团队 "${name}" 停止结果：${memberNames.length - failed.length}/${memberNames.length} 成功。`;
        const text = [summary, ...lines].join("\n");
        return failed.length > 0
          ? toolErrorResult(text, { team: name, failed })
          : toolTextResult(text, { team: name, stopped: memberNames.length, failed: [] });
      } catch (error) {
        return toolErrorResult(`停止团队失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_delete (A3 修复：删除前先停成员并标记 tickets deleted) --------
  compat.registerTool(defineCompatTool({
    name: "team_delete",
    label: "删除团队",
    description:
      "先停止全部成员，再标记工单列表关闭并删除团队数据。不可恢复。除非用户明确要求删除，调用前先向用户确认。",
    parameters: Type.Object({
      team_name: Type.Optional(Type.String({ description: "团队名；缺省用当前团队上下文" })),
      force: Type.Optional(Type.Boolean({ description: "强制删除（即使部分成员停止失败仍继续删盘；不允许绕过未确认启动/复活）" })),
    }),
    async execute(_id, params) {
      const denial = requireTeamLead(runtime);
      if (denial) return toolErrorResult(denial);
      try {
        const name = params.team_name || resolveTeamContext(runtime.teamName);
        if (!name) throw new Error("未指定团队名，且当前会话没有团队上下文。");
        const team = await readTeamFileAsync(name);
        if (!team) return toolErrorResult(`团队 "${name}" 不存在。`);
        const scope=await captureMailboxDirectoryScope(team.name,{observeRuntime:false});
        const assertCurrent=()=>assertNoUnresolvedTeamMemberEffects(scope);
        await assertCurrent();
        const env = runtime.envFor(name);
        const memberNames = (await readMergedMemberNames(name)).filter((m) => m !== TEAM_LEAD_NAME);
        const stopFailures: Array<{ name: string; error: string }> = [];
        for (const memberName of memberNames) {
          await assertCurrent();
          const res = await env.lifecycle.release(memberName, { tombstone: false,assertBeforeStop:assertCurrent });
          await assertCurrent();
          if (res.stopError) stopFailures.push({ name: memberName, error: res.stopError });
        }
        if (stopFailures.length > 0 && !params.force) {
          const detail = stopFailures.map((f) => `${f.name}: ${f.error}`).join("; ");
          return toolErrorResult(`删除已中止：以下成员停止失败（${detail}）。排查后再试，或传 force=true。`);
        }
        await assertCurrent();
        await tickets.markTicketListDeleted(name,assertCurrent);
        await assertCurrent();
        dropBus(name);
        dropLifecycle(name);
        await deleteTeamDir(name);
        return toolTextResult(
          stopFailures.length > 0
            ? `团队 "${name}" 已强制删除（但 ${stopFailures.length} 名成员停止曾报错）。`
            : `团队 "${name}" 已停止全部成员并删除。`,
        );
      } catch (error) {
        return toolErrorResult(`删除团队失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_message (B2 合并名册 + @idle 群组寻址) -----------------------
  compat.registerTool(defineCompatTool({
    name: "team_message",
    label: "发送消息",
    description:
      "按名字给成员发消息，用 \"*\" 广播，或用 \"@idle\" 发给所有空闲且未熔断的成员。"
      + "返回投递回执（复活成功后会立即调度投递触发复活的那条消息）。\n\n"
      + "siblings 之间只在解阻塞时通信，不做闲聊。",
    parameters: Type.Object({
      recipient: Type.String({ description: "成员名、\"*\" 全体、或 \"@idle\" 空闲成员" }),
      message: Type.String({ description: "消息内容" }),
      summary: Type.Optional(Type.String({ description: "5-10 字短摘要" })),
      team_name: Type.Optional(Type.String({ description: "团队名；缺省用当前团队上下文" })),
    }),
    async execute(_id, params) {
      try {
        const name = params.team_name || resolveTeamContext(runtime.teamName);
        if (!name) throw new Error("未指定团队名，且当前会话没有团队上下文。");
        const team = await readTeamFileAsync(name);
        if (!team) return toolErrorResult(`团队 "${name}" 不存在。`);
        const from = resolveAgentName(runtime.agentName) || TEAM_LEAD_NAME;
        const env = runtime.envFor(name);

        if (params.recipient !== "*" && params.recipient !== "@idle") {
          const allMembers = await readMergedMemberNames(name);
          if (!allMembers.includes(params.recipient)) {
            return toolErrorResult(`${params.recipient}：不是该团队成员。`);
          }
        }
        const receipt = await env.bus.send({
          from,
          to: params.recipient,
          body: params.message,
          ...(params.summary ? { summary: params.summary } : {}),
        });
        return toolTextResult(formatReceipt(receipt));
      } catch (error) {
        return toolErrorResult(`team_message 失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_status (B2 合并名册 + 熔断态) --------------------------------
  compat.registerTool(defineCompatTool({
    name: "team_status",
    label: "团队状态",
    description:
      "查看团队当前状态：成员及其生命周期状态（idle/running/parked/aborted + 熔断标记）、计划状态与任务、以及欠我回复的成员。",
    parameters: Type.Object({
      team_name: Type.Optional(Type.String({ description: "团队名；缺省用当前团队上下文" })),
    }),
    async execute(_id, params) {
      try {
        const name = params.team_name || resolveTeamContext(runtime.teamName);
        const names = name ? [name] : await listTeamNames();
        if (names.length === 0) return toolTextResult("暂无团队。用 team_create 创建一个。");
        const self = resolveAgentName(runtime.agentName) || TEAM_LEAD_NAME;
        const lines: string[] = [];
        for (const teamName of names) {
          const team = await readTeamFileAsync(teamName);
          if (!team) continue;
          lines.push(`团队：${teamName}${team.description ? ` — ${team.description}` : ""}`);
          const env = runtime.envFor(teamName);
          const lifecycle = await env.lifecycle.list();
          const allMemberNames = await readMergedMemberNames(teamName);
          for (const memberName of allMemberNames) {
            const configEntry = team.members.find((m) => m.name === memberName);
            const entry = lifecycle.find((item) => item.name === memberName);
            const state = memberName === TEAM_LEAD_NAME ? "(lead)" : entry ? entry.status : "未登记";
            const broken = entry?.circuitBroken ? " [CIRCUIT_BROKEN]" : "";
            const session = entry?.sessionId ? ` session=${entry.sessionId}` : "";
            lines.push(`  - ${memberName} [${configEntry?.agentType || "general-purpose"}] ${state}${broken}${session}`);
          }
          const plan = await readTeamPlan(teamName).catch(() => null);
          if (plan) {
            lines.push(`  计划：${plan.state}（revision ${plan.revision}）`);
            for (const task of plan.tasks) {
              lines.push(`    [${task.id}] ${task.subject} → ${task.ownerId || "(未分配)"}${task.dependencies.length ? `（依赖：${task.dependencies.join(", ")}）` : ""}`);
            }
          }
          const owing = env.bus.unansweredSends(self, 0);
          if (owing.length > 0) lines.push(`  欠我回复：${owing.map((item) => item.to).join(", ")}`);
          lines.push("");
        }
        return toolTextResult(lines.join("\n").trim());
      } catch (error) {
        return toolErrorResult(`team_status 失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_wait ---------------------------------------------------------
  compat.registerTool(defineCompatTool({
    name: "team_wait",
    label: "等待回复",
    description:
      "阻塞等待一条回复，不轮询。指定 recipient 时只等它；不指定时只等欠我回复的人。",
    parameters: Type.Object({
      recipient: Type.Optional(Type.String({ description: "只等这个成员；缺省时只等欠我回复的人" })),
      timeout_ms: Type.Optional(Type.Number({ description: "超时毫秒数（默认 120000；<=0 表示一直等）" })),
      team_name: Type.Optional(Type.String({ description: "团队名；缺省用当前团队上下文" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      try {
        const name = params.team_name || resolveTeamContext(runtime.teamName);
        if (!name) throw new Error("未指定团队名，且当前会话没有团队上下文。");
        const team = await readTeamFileAsync(name);
        if (!team) return toolErrorResult(`团队 "${name}" 不存在。`);
        const env = runtime.envFor(name);
        const self = resolveAgentName(runtime.agentName) || TEAM_LEAD_NAME;
        const timeout = params.timeout_ms === undefined ? 120_000 : params.timeout_ms;

        let filter: { from?: string; directOnly?: boolean; repliesFrom?: string[] };
        if (params.recipient) {
          filter = { from: params.recipient };
        } else {
          const owing = env.bus.unansweredSends(self, 0).map((item) => item.to);
          if (owing.length === 0) return toolTextResult("当前没有欠我回复的成员。");
          filter = { directOnly: true, repliesFrom: owing };
        }

        const sessionId=runtime.getSessionInfo(ctx).sessionId;
        const message = await env.bus.wait(self, filter, timeout, signal,{
          ...(sessionId&&sessionId!=="unknown-session"?{expectedSessionId:sessionId}:{})});

        if (!message) return toolTextResult(`等待超时（${timeout}ms），尚未收到期待的回复。`);
        return toolTextResult(`来自 ${message.from} 的回复：\n${message.body}`);
      } catch (error) {
        return toolErrorResult(`team_wait 失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_result -------------------------------------------------------
  compat.registerTool(defineCompatTool({
    name: "team_result",
    label: "获取成员结果",
    description:
      "读取某个成员的最新运行结果。默认立即返回当前状态；wait=true 时阻塞等待其结束。",
    parameters: Type.Object({
      member: Type.String({ description: "成员名或会话 ID" }),
      wait: Type.Optional(Type.Boolean({ description: "是否阻塞等待到该成员结束（默认 false）" })),
      timeout_ms: Type.Optional(Type.Number({ description: "wait 的超时毫秒数（默认 300000）" })),
      team_name: Type.Optional(Type.String({ description: "团队名；缺省用当前团队上下文" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      try {
        const name = params.team_name || resolveTeamContext(runtime.teamName);
        if (!name) throw new Error("未指定团队名，且当前会话没有团队上下文。");
        const env = runtime.envFor(name);
        // Resolve both documented member names and session IDs to a current
        // team registration before looking at execution evidence.
        let entry = await env.lifecycle.get(params.member);
        if (!entry) {
          const matches = (await env.lifecycle.list()).filter(member => member.sessionId === params.member);
          if (matches.length > 1) return toolTextResult("成员会话归属不唯一，完成状态未知。");
          entry = matches[0];
        }
        if (await env.lifecycle.hasReadFailure()) return toolTextResult("成员生命周期记录损坏或不可读，完成状态未知。");
        if (!entry?.sessionId) return toolTextResult(`成员 ${params.member}：暂无运行记录（当前团队归属未确认，完成状态未知）。`);
        const sessionId = entry.sessionId;
        const original=entry;
        const directory=await env.directory;
        const unknown=()=>toolTextResult(`成员会话 ${sessionId}：完成回执未确认（unknown）。成员登记或持久记录已变化，完成状态未知。`);
        if(!directory)return unknown();
        let scope;
        try{scope=await captureOrdinaryMailboxScope(directory,entry.name);}catch{return unknown();}
        const currentResultScope=async(exactGeneration:boolean)=>{
          try{
            await verifyOrdinaryMailboxScope(scope,false);
            const current=await env.lifecycle.get(original.name);
            if(!current||peekLifecycle(name)!==env.lifecycle||current.sessionId!==sessionId||
              current.executionId!==original.executionId||current.sessionFile!==original.sessionFile||
              (exactGeneration&&current.generation!==original.generation)||await env.lifecycle.hasReadFailure())return false;
            await assertPersistedFinishSnapshot(directory,env.lifecycle);
            await verifyOrdinaryMailboxScope(scope,false);
            return true;
          }catch{return false;}
        };
        if(!await currentResultScope(!original.executionId))return unknown();
        if (entry.executionId || entry.completionEvidenceInvalid) {
          const expected = entry;
          if (params.wait && !entry.completionEvidenceInvalid && !entry.completionReceipt) {
            entry = await waitForRecordedCompletion(env, entry, params.timeout_ms ?? 300_000, signal);
          }
          if (!entry || entry.executionId !== expected.executionId || entry.sessionId !== sessionId ||
              entry.completionEvidenceInvalid || !entry.completionReceipt) {
            return toolTextResult(`成员会话 ${sessionId}：完成回执未确认（unknown）。不能据此判定已结束、失败或验收；未自动重派。`);
          }
          // Current host.get may project an orphan as aborted or return a
          // different attempt's retained output. Only matching digest content
          // may supplement the recorded historical receipt.
          const receipt = entry.completionReceipt;
          let output = "";
          if (receipt.resultSha256 || receipt.errorSha256) {
            try {
              const handle = await host.get(sessionId, ctx as CompatToolContext);
              if (handle?.sessionId === sessionId && (!entry.sessionFile || handle.sessionFile === entry.sessionFile)) {
                if (handle.result !== undefined && receipt.resultSha256 === completionDigest(handle.result)) output += `\n产出（回执摘要匹配）：\n${handle.result}`;
                if (handle.error !== undefined && receipt.errorSha256 === completionDigest(handle.error)) output += `\n错误（回执摘要匹配）：${handle.error}`;
              }
            } catch { /* Historical receipt remains valid without live result access. */ }
          }
          const current = await env.lifecycle.get(entry.name);
          if (!await currentResultScope(false) || peekLifecycle(name) !== env.lifecycle || current?.executionId !== receipt.executionId ||
              current.sessionId !== sessionId || current.completionReceipt?.generation !== receipt.generation || current.completionEvidenceInvalid) {
            return toolTextResult(`成员会话 ${sessionId}：读取期间成员归属已变更，完成状态未知。`);
          }
          return toolTextResult(`成员会话 ${sessionId}：${isLifecyclePersisted() ? "已持久记录" : "进程内记录"}的历史完成回执 ${receipt.status}；不代表当前会话活动状态或独立验收。${output}`, {
            evidence: "host-completion-receipt", executionId: receipt.executionId,
            generation: receipt.generation, status: receipt.status, observedAt: receipt.observedAt,
            acceptance: "unknown",
          });
        }

        const get=()=>host.get(sessionId,ctx as CompatToolContext);
        const matches=(handle:MemberRunHandle)=>handle.sessionId===sessionId&&
          (!original.sessionFile||handle.sessionFile===original.sessionFile)&&
          (handle.teamName===undefined||handle.teamName===name)&&
          (handle.agentName===undefined||handle.agentName===original.name)&&!handle.executionId;
        const handle=await get();
        if(!await currentResultScope(true)||handle&&!matches(handle))return unknown();
        if (handle?.settlementUnconfirmed) return toolTextResult(`成员会话 ${sessionId}：宿主运行记录中断，完成状态未知（未确认终态）。`);
        if (!params.wait || handle&&["completed","failed","aborted"].includes(handle.status)) {
          if (!handle) return toolTextResult(`成员 ${params.member}：暂无运行记录（会话 ${sessionId}）。`);
          return toolTextResult(renderHandle(handle));
        }

        const timeout = params.timeout_ms === undefined ? 300_000 : params.timeout_ms;
        const finished = await waitForFinish(host, sessionId, timeout, signal, matches,get);
        if(!await currentResultScope(true))return unknown();
        if (!finished) return toolTextResult(`成员 ${params.member}：等待超时（${timeout}ms）。`);
        return toolTextResult(renderHandle(finished));
      } catch (error) {
        return toolErrorResult(`team_result 失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_accept (防假交付：支持结构化 evidence 与 verdict) ------------
  compat.registerTool(defineCompatTool({
    name: "team_accept",
    label: "验收结果",
    description:
      "仅当前团队的已确认负责人可验收成员产出并记入 accepted 账本。成员交流及回执请用 team_message 或 team_ticket ack。支持附带结构化验证证据（command + exit_code + assertions）与 verdict（pass/fail/needs_review）。\n"
      + "若 verdict=pass 且存在 exit_code !== 0 的证据，工具会拒绝验收以防止假交付。",
    parameters: Type.Object({
      member: Type.String({ description: "成员名" }),
      summary: Type.Optional(Type.String({ description: "验收结论（可选）" })),
      verdict: Type.Optional(Type.Union([
        Type.Literal("pass"),
        Type.Literal("fail"),
        Type.Literal("needs_review"),
      ])),
      evidence: Type.Optional(Type.Array(Type.Object({
        command: Type.String(),
        exit_code: Type.Number(),
        assertions: Type.Optional(Type.Number()),
        summary: Type.Optional(Type.String()),
      }))),
      team_name: Type.Optional(Type.String({ description: "团队名；缺省用当前团队上下文" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const denial = requireTeamLead(runtime);
      if (denial) return toolErrorResult(denial);
      try {
        const name = params.team_name || resolveTeamContext(runtime.teamName);
        if (!name) throw new Error("未指定团队名，且当前会话没有团队上下文。");
        if (runtime.teamName && runtime.teamName !== name) return toolErrorResult("当前负责人会话不属于该团队。");
        const reviewer = runtime.getSessionInfo(ctx as CompatToolContext).sessionId;
        if (!reviewer || reviewer === "unknown-session") return toolErrorResult("负责人会话身份未确认，不能验收。");
        const evidence = params.evidence ?? [];
        const hasFailedEvidence = evidence.some((item) => item.exit_code !== 0);
        if (params.verdict === "pass" && hasFailedEvidence) {
          return toolErrorResult("验证证据包含失败命令（exit_code !== 0），不能标为 pass。");
        }
        const verdict = params.verdict ?? (evidence.length > 0 ? (hasFailedEvidence ? "needs_review" : "pass") : undefined);
        const accepting = verdict === undefined || verdict === "pass";
        const verified = verdict === "pass" && evidence.length > 0 && !hasFailedEvidence;
        const directory = await captureMailboxDirectoryScope(name);
        const assertReviewer = async () => {
          if (await readScopedReviewerSession(directory) !== reviewer ||
              runtime.getSessionInfo(ctx as CompatToolContext).sessionId !== reviewer) {
            throw new Error("当前会话不是该团队已确认的负责人，验收未授权或已失效。");
          }
        };
        await assertReviewer();
        if (!(await readMergedMemberNames(name)).includes(params.member)) {
          return toolErrorResult("成员不属于当前团队，不能验收。");
        }
        const scope = await captureOrdinaryMailboxScope(directory, params.member);
        const env = runtime.envFor(name);
        const boundDirectory=await env.directory;
        if(!boundDirectory)return toolErrorResult("团队原始登记未确认，不能验收。");
        await verifyMailboxDirectoryScope(boundDirectory,false);
        const entry = await env.lifecycle.get(params.member);
        if (!entry?.sessionId || await env.lifecycle.hasReadFailure()) {
          return toolErrorResult("成员运行归属未确认，不能验收。");
        }
        const sessionId = entry.sessionId;
        const receipt = entry.completionReceipt;
        const current = async () => {
          await assertReviewer();
          await verifyMailboxDirectoryScope(boundDirectory,false);
          await verifyOrdinaryMailboxScope(scope, false);
          const latest = await env.lifecycle.get(params.member);
          if (peekLifecycle(name) !== env.lifecycle || await env.lifecycle.hasReadFailure() ||
              latest?.sessionId !== sessionId || latest.generation !== entry.generation ||
              latest.executionId !== entry.executionId || latest.sessionFile !== entry.sessionFile) {
            throw new Error("成员归属或代际已变化，验收未确认。");
          }
          await assertPersistedFinishSnapshot(boundDirectory,env.lifecycle);
        };
        await current();
        let handle: MemberRunHandle | null = null;
        try {
          handle = await host.get(sessionId, ctx as CompatToolContext);
        } catch (error) {
          if (!entry.executionId) throw error;
          // Host access is optional for a committed tracked receipt.
        }
        const matchingHandle = handle?.sessionId === sessionId &&
          (!entry.sessionFile || handle.sessionFile === entry.sessionFile) &&
          (handle.teamName === undefined || handle.teamName === name) &&
          (handle.agentName === undefined || handle.agentName === params.member) &&
          !handle.settlementUnconfirmed && (!entry.executionId || handle.executionId === entry.executionId);
        // For tracked executions the committed receipt, not a host fallback,
        // proves completion. A host result is only supplemental if its digest
        // matches. Legacy executions need a matching completed host handle.
        const completed = !entry.completionEvidenceInvalid && (entry.executionId
          ? receipt?.executionId === entry.executionId && receipt?.status === "completed"
          : matchingHandle && handle?.status === "completed");
        if (accepting && !completed) return toolErrorResult("成员完成回执未确认或未成功完成，不能标为通过。");
        const result = matchingHandle && handle?.result !== undefined &&
          (!entry.executionId || receipt?.resultSha256 === completionDigest(handle.result)) ? handle.result : undefined;
        const self = resolveAgentName(runtime.agentName) || TEAM_LEAD_NAME;
        await current();
        await appendAccepted(name, {
          member: params.member,
          sessionId,
          reviewerSessionId: reviewer,
          ...(entry.executionId ? { executionId: entry.executionId } : {}),
          summary: params.summary,
          result,
          verdict,
          evidence,
          verified,
          at: new Date().toISOString(),
        }, current);
        if (accepting) env.bus.recordReply(params.member, self);
        const warn = evidence.length === 0 ? "\n注意：未附验证证据（unverified）。" : "";
        const text = result ? `\n产出：\n${result}` : "";
        return toolTextResult(
          `${accepting ? "已验收" : "已记录审核结论："}成员 ${params.member}${params.verdict ? `（${params.verdict}）` : ""}。${params.summary ? `结论：${params.summary}` : ""}${warn}${text}`,
          { member: params.member, verified, verdict: params.verdict, evidenceCount: evidence.length },
        );
      } catch (error) {
        return toolErrorResult(`team_accept 失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_cancel: explicit, scope-bound member cancellation ----------------
  compat.registerTool(defineCompatTool({
    name: "team_cancel",
    label: "取消成员",
    description:
      "仅已确认的团队负责人或当前成员自己可取消该成员的运行，保留会话文件（tombstone）；日后可用 team_message 触发复活。未确认的启动/复活不会被判定为已取消。",
    parameters: Type.Object({
      member: Type.String({ description: "成员名" }),
      reason: Type.Optional(Type.String({ description: "取消原因" })),
      team_name: Type.Optional(Type.String({ description: "团队名；缺省用当前团队上下文" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      try {
        const name = params.team_name || resolveTeamContext(runtime.teamName);
        if (!name) throw new Error("未指定团队名，且当前会话没有团队上下文。");
        const self=resolveAgentName(runtime.agentName)||TEAM_LEAD_NAME;
        if(params.member===TEAM_LEAD_NAME||(self!==TEAM_LEAD_NAME&&self!==params.member))
          return toolErrorResult("仅负责人可取消其他成员，不可取消团队负责人。");
        const caller=runtime.getSessionInfo(ctx as CompatToolContext).sessionId;
        const actor=await captureTicketActor(runtime,name,self,ctx as CompatToolContext);
        if(!(await readMergedMemberNames(name)).includes(params.member))
          return toolErrorResult("成员不属于当前团队，未执行取消。");
        const directory=await captureMailboxDirectoryScope(name,{observeRuntime:false});
        const scope=await captureOrdinaryMailboxScope(directory,params.member);
        await assertNoUnresolvedTeamMemberEffects(directory);
        const env=runtime.envFor(name);
        const boundDirectory=await env.directory;
        if(!boundDirectory)return toolErrorResult("团队原始登记未确认，未执行取消。");
        const entry=await env.lifecycle.get(params.member);
        if(!entry?.sessionId||await env.lifecycle.hasReadFailure())
          return toolErrorResult("成员会话尚未登记或无法核对，未执行取消。");
        const stillCurrent=()=>peekLifecycle(name)===env.lifecycle&&runtime.getSessionInfo(ctx as CompatToolContext).sessionId===caller;
        const verifyScope=async()=>{
          await verifyMailboxDirectoryScope(boundDirectory,false);
          await verifyOrdinaryMailboxScope(scope,false);
          await assertNoUnresolvedTeamMemberEffects(directory);
          if(!stillCurrent()||await env.lifecycle.hasReadFailure())
            throw Error("成员会话或代际已变化，取消结果待确认。");
          await assertPersistedFinishSnapshot(boundDirectory,env.lifecycle);
        };
        const assertBeforeStop=async()=>{
          await actor.guard();
          await verifyScope();
          const current=await env.lifecycle.get(params.member);
          if(!current||current.sessionId!==entry.sessionId||current.generation!==entry.generation||
              current.executionId!==entry.executionId||current.sessionFile!==entry.sessionFile)
            throw Error("目标成员会话或代际已变化，未执行取消。");
        };
        await assertBeforeStop();
        const result=await env.lifecycle.release(params.member,{tombstone:true,strictStop:true,
          expected:{generation:entry.generation,sessionId:entry.sessionId,executionId:entry.executionId},
          stillCurrent,assertBeforeStop});
        await verifyScope();
        // Self-cancel intentionally ends the active actor. Revalidate the
        // exact caller identity and new durable receipt, not active status.
        if(self===TEAM_LEAD_NAME)await actor.guard();
        const latest=await env.lifecycle.get(params.member);
        if(result.stopError||result.name!==params.member||result.status!=="aborted"||
          result.sessionId!==entry.sessionId||result.executionId!==entry.executionId||
          result.sessionFile!==entry.sessionFile||result.generation!==entry.generation+1||
          !latest||!isDeepStrictEqual(result,latest)||!stillCurrent())
          throw Error("取消回执未确认，请刷新核对；不会自动重试。");
        return toolTextResult(
          `成员 ${params.member} 已取消${params.reason ? `（${params.reason}）` : ""}；会话已保留，可用 team_message 触发复活。`,
        );
      } catch (error) {
        return toolErrorResult(`team_cancel 失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_list ---------------------------------------------------------
  compat.registerTool(defineCompatTool({
    name: "team_list",
    label: "列出团队",
    description: "列出本机所有团队及其成员数、计划状态。",
    parameters: Type.Object({}),
    async execute() {
      try {
        const names = await listTeamNames();
        if (names.length === 0) return toolTextResult("暂无团队。");
        const lines: string[] = [];
        for (const teamName of names) {
          const team = await readTeamFileAsync(teamName);
          if (!team) continue;
          const plan = await readTeamPlan(teamName).catch(() => null);
          const merged = await readMergedMemberNames(teamName);
          lines.push(`- ${team.name} (${teamName})：${merged.length} 名成员${plan ? `，计划 ${plan.state}` : "，无计划"}`);
        }
        return toolTextResult(lines.join("\n"));
      } catch (error) {
        return toolErrorResult(`team_list 失败：${errorMessage(error)}`);
      }
    },
  }));

  // --- team_ticket (U1–U4: 原子 claim、运行时 DAG dependsOn、revision 乐观锁、防幽灵复活) ---
  compat.registerTool(defineCompatTool({
    name: "team_ticket",
    label: "工单",
    description:
      "管理工单（Ticket / Mandate / Assignment 三段式 + 运行时 DAG + 原子领取）。\n\n"
      + "operation:\n"
      + "  create    建工单，可选 mandate、assignees、depends_on\n"
      + "  list      列出本团队工单（含状态、依赖、revision 与 assignment 汇总）\n"
      + "  show      看单个工单详情\n"
      + "  claim     成员原子领取一个无未决依赖且未被抢占的工单\n"
      + "  depend    添加运行时依赖（ticket_id 依赖 depends_on_id，自动拒环）\n"
      + "  undepend  移除运行时依赖\n"
      + "  mandate   追加一条不可变 Mandate（变更须新建 + revokes）\n"
      + "  assign    给工单派新活\n"
      + "  progress  推进 assignment：running | ended\n"
      + "  end       结束工单（须先明确结算所有派活；结束不代表验收通过）\n"
      + "  subscribe 设置订阅者\n"
      + "  post      在工单讨论帖发言并按订阅关系扇出\n"
      + "  ack       对某条消息回执已读\n"
      + "  unacked   查询未确认消息",
    parameters: Type.Object({
      operation: Type.Union([
        Type.Literal("create"),
        Type.Literal("list"),
        Type.Literal("show"),
        Type.Literal("claim"),
        Type.Literal("depend"),
        Type.Literal("undepend"),
        Type.Literal("mandate"),
        Type.Literal("assign"),
        Type.Literal("progress"),
        Type.Literal("end"),
        Type.Literal("subscribe"),
        Type.Literal("post"),
        Type.Literal("ack"),
        Type.Literal("unacked"),
      ]),
      team_name: Type.Optional(Type.String()),
      ticket_id: Type.Optional(Type.String()),
      subject: Type.Optional(Type.String()),
      description: Type.Optional(Type.String()),
      mandate: Type.Optional(Type.String()),
      revokes: Type.Optional(Type.String()),
      assignees: Type.Optional(Type.Array(Type.String())),
      assignee: Type.Optional(Type.String()),
      assignment_id: Type.Optional(Type.String()),
      status: Type.Optional(Type.String()),
      outcome: Type.Optional(Type.String()),
      result: Type.Optional(Type.String()),
      subscribers: Type.Optional(Type.Array(Type.String())),
      text: Type.Optional(Type.String()),
      message_id: Type.Optional(Type.String()),
      depends_on: Type.Optional(Type.Array(Type.String())),
      depends_on_id: Type.Optional(Type.String()),
      expected_revision: Type.Optional(Type.Number()),
      mark_in_progress: Type.Optional(Type.Boolean()),
      allow_busy: Type.Optional(Type.Boolean()),
      expected: Type.Optional(Type.Array(
        Type.Object({
          message_id: Type.String(),
          readers: Type.Array(Type.String()),
        }),
      )),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      try {
        const name = params.team_name || resolveTeamContext(runtime.teamName);
        if (!name) return toolErrorResult("未指定团队名，且当前会话没有团队上下文。");
        const team = await readTeamFileAsync(name);
        if (!team) return toolErrorResult(`团队 "${name}" 不存在。`);
        const self = resolveAgentName(runtime.agentName) || TEAM_LEAD_NAME;
        const readOnly = params.operation === "list" || params.operation === "show" || params.operation === "unacked";
        const isLead = self === TEAM_LEAD_NAME;
        const actor = !readOnly ? await captureTicketActor(runtime, name, self, ctx as CompatToolContext) : undefined;
        const guard = actor?.guard;
        if (guard && !isLead) {
          const control = ["assign", "end", "depend", "undepend", "mandate"].includes(params.operation);
          if (control) return toolErrorResult("此工单管理操作仅限当前团队负责人。");
          if ((params.operation === "claim" && params.assignee?.trim() && params.assignee.trim() !== self)
              || (params.operation === "create" && params.assignees?.some(assignee => assignee !== self))) {
            return toolErrorResult("成员只能为自己领取或创建派活。");
          }
        }
        const validateAssignees = async (names: string[]) => {
          const currentMembers = await readMergedMemberNames(name);
          if (names.some(member => !currentMembers.includes(member))) throw new Error("派活目标不属于当前团队。");
        };
        const withTarget = async (member: string): Promise<ObservedAssignmentCustody> => {
          await validateAssignees([member]);
          if (!isLead) {
            if (!actor?.custody || member !== self) throw new Error("成员原执行归属未确认。");
            return {custody:actor.custody,assertCurrent:actor.guard};
          }
          return observeAssignmentCustody(name,member);
        };
        const combine = (targets: ObservedAssignmentCustody[]) => async () => {
          await guard?.();
          for (const target of targets) await target.assertCurrent();
        };
        const unbound = "（所属执行尚未确认，须由负责人明确重新分配后成员才可推进）";
        const ticketId = params.ticket_id?.trim();
        const needTicket = (): string => {
          if (!ticketId) throw new Error(`${params.operation} 需要 ticket_id。`);
          return ticketId;
        };

        switch (params.operation) {
          case "create": {
            if (!params.subject?.trim()) return toolErrorResult("create 需要 subject。");
            const targets = await Promise.all((params.assignees ?? []).map(async assignee=>({assignee,...await withTarget(assignee)})));
            const ticket = await tickets.createTicket({
              guard:combine(targets),
              teamName: name,
              subject: params.subject,
              ...(params.description ? { description: params.description } : {}),
              createdBy: self,
              ...(params.mandate ? { mandateStatement: params.mandate } : {}),
              ...(params.depends_on ? { dependsOn: params.depends_on } : {}),
              ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
              assignees: targets.map(({assignee,custody})=>({assignee,custody})),
            });
            return toolTextResult(
              `工单已创建：${ticket.id}\n标题：${ticket.subject}\n`
              + `mandates ${ticket.mandates.length} 条，assignments ${ticket.assignments.length} 个，依赖 ${ticket.dependsOn.length} 个。` + (targets.some(target=>!target.custody)?unbound:""),
            );
          }

          case "list": {
            const [all, revision] = await Promise.all([
              tickets.listTickets(name),
              tickets.readTicketsRevision(name),
            ]);
            if (all.length === 0) return toolTextResult(`本团队暂无工单（revision ${revision}）。`);
            const lines = all.map((ticket) => {
              const running = ticket.assignments.filter((a) => a.status === "running").length;
              const ended = ticket.assignments.filter((a) => a.status === "ended").length;
              const deps = ticket.dependsOn.length ? `，依赖 ${ticket.dependsOn.join(",")}` : "";
              return `- ${ticket.id} [${ticket.status}] ${ticket.subject} — assignments ${ticket.assignments.length}（running ${running} / ended ${ended}），订阅 ${ticket.subscribers.length}${deps}`;
            });
            return toolTextResult(`revision ${revision}\n${lines.join("\n")}`);
          }

          case "show": {
            const ticket = await tickets.readTicket(name, needTicket());
            if (!ticket) return toolErrorResult(`工单 ${ticketId} 不存在。`);
            return toolTextResult(JSON.stringify(ticket, null, 2));
          }

          case "claim": {
            const claimant = params.assignee?.trim() || self;
            const target = await withTarget(claimant);
            const res = await tickets.claimTicket(name, needTicket(), claimant, {
              guard:combine([target]), custody:target.custody, requireCustody:!isLead,
              ...(params.mark_in_progress !== undefined ? { markInProgress: params.mark_in_progress } : {}),
              ...(params.allow_busy !== undefined ? { allowBusy: params.allow_busy } : {}),
              ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
            });
            if (!res.ok) {
              const detail = res.reason==="ownership_unconfirmed" ? unbound :
                res.blockingIds?.length ? `（未完成依赖：${res.blockingIds.join(", ")}）` : "";
              return toolErrorResult(`领取失败：${res.reason}${detail}`, res);
            }
            return toolTextResult(
              res.alreadyMine
                ? `你已持有工单 ${res.ticket.id} 的活跃派活 ${res.assignment.id}（${res.assignment.status}）。`
                : `已领取工单 ${res.ticket.id} → ${res.assignment.id}（${res.assignment.status}，revision ${res.revision}）。`,
              res,
            );
          }

          case "depend": {
            const depId = params.depends_on_id?.trim();
            if (!depId) return toolErrorResult("depend 需要 depends_on_id。");
            const res = await tickets.addDependency(name, needTicket(), depId, {
              guard,
              ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
            });
            return toolTextResult(`已添加依赖：${res.ticket.id} 依赖 ${depId}（revision ${res.revision}）。`, res);
          }

          case "undepend": {
            const depId = params.depends_on_id?.trim();
            if (!depId) return toolErrorResult("undepend 需要 depends_on_id。");
            const res = await tickets.removeDependency(name, needTicket(), depId, {
              guard,
              ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
            });
            return toolTextResult(`已移除依赖：${res.ticket.id} 不再依赖 ${depId}（revision ${res.revision}）。`, res);
          }

          case "mandate": {
            if (!params.mandate?.trim()) return toolErrorResult("mandate 需要 mandate 内容。");
            const { ticket, mandate } = await tickets.addMandate(name, needTicket(), {
              guard,
              statement: params.mandate,
              issuedBy: self,
              ...(params.revokes ? { revokes: params.revokes } : {}),
              ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
            });
            return toolTextResult(
              `已追加 Mandate ${mandate.id}${params.revokes ? `（并撤销 ${params.revokes}）` : ""}。当前 ${ticket.mandates.length} 条。`,
            );
          }

          case "assign": {
            if (!params.assignee?.trim()) return toolErrorResult("assign 需要 assignee。");
            const target = await withTarget(params.assignee);
            const { ticket, assignment } = await tickets.addAssignment(name, needTicket(), {
              guard:combine([target]), assignee: params.assignee, custody:target.custody,
              ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
            });
            return toolTextResult(`已派活：${assignment.id} → ${assignment.assignee}（pending）。工单现有 ${ticket.assignments.length} 个 assignment。` + (!target.custody?unbound:""));
          }

          case "progress": {
            if (!params.assignment_id?.trim()) return toolErrorResult("progress 需要 assignment_id。");
            const status = params.status?.trim();
            if (status !== "running" && status !== "ended") return toolErrorResult("progress 的 status 必须是 running 或 ended。");
            const outcome = params.outcome?.trim();
            if (outcome && !["completed", "failed", "cancelled"].includes(outcome)) {
              return toolErrorResult("outcome 必须是 completed / failed / cancelled。");
            }
            const { assignment } = await tickets.setAssignmentStatus(name, needTicket(), params.assignment_id, {
              guard, ...(!isLead ? { expectedAssignee: self,actorCustody:actor?.custody } : {}),
              status,
              ...(params.result !== undefined ? { result: params.result } : {}),
              ...(outcome ? { outcome: outcome as "completed" | "failed" | "cancelled" } : {}),
              ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
            });
            return toolTextResult(`Assignment ${assignment.id} → ${assignment.status}${assignment.outcome ? `（${assignment.outcome}）` : ""}。`);
          }

          case "end": {
            const ticket = await tickets.endTicket(name, needTicket(), {
              guard,
              ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
            });
            return toolTextResult(`工单 ${ticket.id} 已结束（ended）。`);
          }

          case "subscribe": {
            const ticket = await tickets.setSubscribers(name, needTicket(), params.subscribers ?? [], guard);
            const allMembers = await readMergedMemberNames(name);
            const unknown = ticket.subscribers.filter((subscriber) => !allMembers.includes(subscriber));
            return toolTextResult(
              `订阅者已设为：${ticket.subscribers.join("、") || "（空）"}。`
              + (unknown.length ? `\n注意：${unknown.join("、")} 不是该团队成员。` : ""),
            );
          }

          case "post": {
            if (!params.text?.trim()) return toolErrorResult("post 需要 text。");
            const { ticket, fanout } = await tickets.postToThread(name, needTicket(), { from: self, text: params.text, guard });
            const env = runtime.envFor(name);
            const receipts: string[] = [];
            for (const recipient of fanout) {
              await guard?.();
              const receipt = await env.bus.send({
                from: self,
                to: recipient,
                body: `[工单 ${ticket.id}] ${params.text}`,
                summary: ticket.subject,
              });
              receipts.push(`  - ${recipient}: ${receipt.outcome}`);
            }
            return toolTextResult(
              `已记入工单 ${ticket.id} 的讨论帖。`
              + (fanout.length ? `\n扇出给 ${fanout.length} 名订阅者：\n${receipts.join("\n")}` : "\n（无订阅者，未扇出。）"),
            );
          }

          case "ack": {
            if (!params.message_id?.trim()) return toolErrorResult("ack 需要 message_id。");
            const receipt = await tickets.recordAck(name, params.message_id, self, guard);
            return toolTextResult(`已回执：${receipt.messageId} 被 ${receipt.reader} 于 ${new Date(receipt.ackedAt).toISOString()} 确认。`);
          }

          case "unacked": {
            const expected = (params.expected ?? []).map((entry) => ({ messageId: entry.message_id, readers: entry.readers }));
            if (expected.length === 0) return toolTextResult("未提供 expected；无需检查。");
            const missing = await tickets.listUnacked(name, expected);
            if (missing.length === 0) return toolTextResult("全部已确认。");
            return toolTextResult(
              `还有 ${missing.length} 条未确认：\n`
              + missing.map((entry) => `  - ${entry.messageId} ← ${entry.reader}`).join("\n"),
            );
          }

          default:
            return toolErrorResult(`未知 operation：${String(params.operation)}`);
        }
      } catch (error) {
        return toolErrorResult(`team_ticket 失败：${errorMessage(error)}`);
      }
    },
  }));
}

function renderHandle(handle: MemberRunHandle): string {
  const parts = [`成员会话 ${handle.sessionId}：${handle.status}`];
  if (handle.result) parts.push(`产出：\n${handle.result}`);
  if (handle.error) parts.push(`错误：${handle.error}`);
  return parts.join("\n");
}

function waitForRecordedCompletion(
  env: TeamEnv,
  expected: MemberLifecycleEntry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<MemberLifecycleEntry | undefined> {
  return new Promise(resolve => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let unsubscribe = () => {};
    let offDispose = () => {};
    const finish = (entry?: MemberLifecycleEntry) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      offDispose();
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(entry);
    };
    const abort = () => finish();
    const check = async () => {
      try {
        const current = await env.lifecycle.get(expected.name);
        if (!current || current.sessionId !== expected.sessionId || current.executionId !== expected.executionId ||
            current.completionEvidenceInvalid) finish();
        else if (current.completionReceipt) finish(current);
      } catch { finish(); }
    };
    unsubscribe = env.bus.onFinish(handle => {
      if (handle.sessionId === expected.sessionId && handle.executionId === expected.executionId) void check();
    });
    offDispose = env.lifecycle.onDispose(() => finish());
    if (settled) return;
    if (timeoutMs > 0) {
      timer = setTimeout(() => finish(), timeoutMs);
      timer.unref?.();
    }
    if (signal?.aborted) finish();
    else signal?.addEventListener("abort", abort, { once: true });
    // Close the race between the caller's first read and listener registration.
    void check();
  });
}

function waitForFinish(
  host: TeamHost,
  sessionId: string,
  timeoutMs: number,
  signal?: AbortSignal,
  matches: (handle:MemberRunHandle)=>boolean = ()=>true,
  readCurrent?:()=>Promise<MemberRunHandle|null>,
): Promise<MemberRunHandle | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let unsubscribe: () => void = () => {};
    const onAbort = () => finish(undefined);
    const finish = (value: MemberRunHandle | undefined) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const observe=(handle:MemberRunHandle|null)=>{
      if(handle&&handle.sessionId===sessionId&&matches(handle)&&!handle.settlementUnconfirmed&&
        ["completed","failed","aborted"].includes(handle.status))finish(handle);
    };
    unsubscribe=host.onFinish(observe);
    if(settled){unsubscribe();return;}
    if(readCurrent)void readCurrent().then(observe,()=>finish(undefined));
    if (timeoutMs > 0) {
      timer = setTimeout(() => finish(undefined), timeoutMs);
      timer.unref?.();
    }
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function appendAccepted(teamName: string, record: Record<string, unknown>, assertCurrent: () => Promise<void>): Promise<void> {
  const { open } = await import("node:fs/promises");
  const { join } = await import("node:path");
  // Do not recreate a deleted team or follow an acceptance-ledger symlink.
  await assertCurrent();
  const file = await open(join(getTeamDir(teamName), "accepted.jsonl"),
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("验收账本无效。");
    await assertCurrent();
    try {
      await file.appendFile(`${JSON.stringify(record)}\n`, "utf8");
      await file.sync();
      await assertCurrent();
    } catch {
      // A write or sync may have taken effect even if readback fails.
      throw new Error("验收写入结果待核对，请勿自动重试。");
    }
  } finally {
    await file.close();
  }
}
