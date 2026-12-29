/**
 * 无人值守兜底——集成层（薄）。
 *
 * 把决策核心的「动作列表」落成三件事：把 prompt 投递给 lead 会话（不在就先 revive）、
 * 给用户发通知、把账本写回磁盘。决策本身不在这里，见 lib/agent-teams-unattended.ts。
 *
 * 为什么是「提醒 lead」而不是桌面直接 approve：approve 是 lead 自己的 team_plan 工具；
 * 桌面直接操作 pi-team 内部要踩 M4（config 的 leadSessionId 恒为 'unknown-session'）与
 * H4（幂等静默失败）。让 AI 自己判断边界更本质。
 *
 * 集成点（调度注册、发命令、通知）保持薄，且**默认实现全部惰性 import**——重模块
 * （rpc-manager 会拖进 pi SDK）只在真正要投递时才加载，启动开销近零，也便于单测注入。
 */
import {
  planUnattendedActions,
  describeAction,
  type UnattendedAction,
  type UnattendedState,
} from "./agent-teams-unattended";
import {
  collectUnattendedInput,
  readUnattendedFile,
  unattendedSettingsPath,
  writeUnattendedState,
  type UnattendedInput,
} from "./agent-teams-unattended-store";

import { assertTeamExecutionAllowed,teamExecutionDecision } from "./team-engine/teamExecutionGate";

async function verifyAutoLead(teamName:string,sessionId:string):Promise<boolean>{
  if(!(await teamExecutionDecision(teamName,"auto-prompt",{sessionId})).allowed)return false;
  const {resolveTeamLeadSession}=await import("./agent-teams-swimlane-store");
  return (await resolveTeamLeadSession(teamName).catch(()=>null))===sessionId
    && (await teamExecutionDecision(teamName,"auto-prompt",{sessionId})).allowed;
}

export interface DeliveryResult {
  ok: boolean;
  reason?: string;
  /** Gate refusal before prompt dispatch, not a consumed retry. */
  blocked?: boolean;
  uncertain?: boolean;
}
import { ScheduledExecutionBlocked,withScheduledSessionEffect,resolveScheduledSessionScope,canContinueScheduledSession,assertScheduledTeamFence } from "./team-engine/scheduledSessionScope";

export type NotifyKind = "nudged" | "needs-human" | "exhausted";

export interface NotifyEvent {
  sessionId: string;
  kind: NotifyKind;
  detail: string;
}

export interface SweepDeps {
  now(): number;
  /** 读配置 + 账本；`filePath` 供 writeState 复用。 */
  readState(): { config: ReturnType<typeof readUnattendedFile>["config"]; state: UnattendedState; filePath: string };
  writeState(state: UnattendedState, filePath: string): void;
  collect(): Promise<UnattendedInput>;
  /** 把 prompt 发给 lead 会话；不在则先 revive。 */
  deliver(sessionId: string, message: string,teamName?:string): Promise<DeliveryResult>;
  /** Production gate before consuming a retry / approval reminder budget. */
  admit?(teamName:string,sessionId:string):Promise<boolean>;
  notify(event: NotifyEvent): Promise<void>;
  log(message: string): void;
}

export interface SweepResult {
  actions: number;
  nudged: number;
  failed: number;
  notified: number;
}

const nudgeKey = (action: UnattendedAction): string =>
  action.kind === "nudge-approval" ? `plan:${action.planId}` : `ticket:${action.ticketId}`;

/**
 * 投递一条 prompt 给 lead 会话。
 *
 * 存活 → 直接 send；不在 → 用 resolveSessionPath 找到会话文件后 startRpcSession 复活再发。
 * lead 正在跑（isRunning）则跳过，避免把提醒塞进一次进行中的运行。
 * 任意失败都如实返回 { ok:false, reason }，绝不静默吞掉。
 *
 * 导出供 B3 计划卡的「用户手动批准」动作复用：批准同样不写盘、只投递 prompt 给 lead，
 * 由 lead 用 team_plan 工具执行（桌面无法自己 launch）。
 */
import { ScheduledPromptOutcomeUncertain, type ScheduledPromptGuard } from "./team-engine/scheduledPromptGuard";
type PromptSession={isAlive():boolean;isRunning():boolean;send(command:Record<string,unknown>):Promise<unknown>;sendScheduledPrompt?(command:Record<string,unknown>,guard:ScheduledPromptGuard):Promise<unknown>};
export interface ScheduledPromptDeps {
  getSession(sessionId:string):PromptSession|undefined;
  resolvePath(sessionId:string):Promise<string|null>;
  openSession(sessionId:string,path:string):Promise<PromptSession>;
}
async function realPromptDeps():Promise<ScheduledPromptDeps>{
  const {getRpcSession,startRpcSession}=await import("./rpc-manager");
  const {resolveSessionPath}=await import("./session-reader");
  return {
    getSession:getRpcSession,resolvePath:resolveSessionPath,
    openSession:async(sessionId,path)=>(await startRpcSession(sessionId,path,undefined,{})).session,
  };
}
async function deliverVerifiedPrompt(sessionId:string,message:string,verify:()=>Promise<void>,supplied?:ScheduledPromptDeps,runEffect:<T>(effect:()=>Promise<T>)=>Promise<T>=(effect)=>effect(),assertCurrent:()=>void=()=>{}):Promise<DeliveryResult>{
  try{
    await verify();
    const deps=supplied??await realPromptDeps();
    const submit=(session:PromptSession)=>{
      const assert=()=>{assertCurrent();if(deps.getSession(sessionId)!==session||!session.isAlive())throw new ScheduledExecutionBlocked();};
      const guarded:ScheduledPromptGuard={assertCurrent:assert,async verify(){assert();await verify();assert();}};
      // Real wrappers must implement the late gate; only injected unit fakes may
      // use the old send seam, never an old hot-reloaded production wrapper.
      if(session.sendScheduledPrompt)return session.sendScheduledPrompt({type:"prompt",message},guarded);
      if(!supplied)throw new ScheduledExecutionBlocked();
      assert();return session.send({type:"prompt",message});
    };
    const existing=deps.getSession(sessionId);
    if(existing?.isAlive()){
      if(existing.isRunning())return {ok:false,reason:"目标会话正在运行，跳过以免打断"};
      await verify();
      if(deps.getSession(sessionId)!==existing||!existing.isAlive()||existing.isRunning())return {ok:false,reason:"目标会话已变化"};
      await runEffect(async()=>{
        if(deps.getSession(sessionId)!==existing||!existing.isAlive()||existing.isRunning())throw new ScheduledExecutionBlocked();
        return submit(existing);
      });
      return {ok:true};
    }
    const path=await deps.resolvePath(sessionId);
    if(!path)return {ok:false,reason:"找不到目标会话文件（可能已被删除）"};
    await verify();
    const concurrent=deps.getSession(sessionId);
    const session=concurrent?.isAlive()?concurrent:await runEffect(()=>deps.openSession(sessionId,path));
    await verify();
    if(!session.isAlive()||session.isRunning()||deps.getSession(sessionId)!==session)return {ok:false,reason:"目标会话已变化"};
    await runEffect(async()=>{
      if(deps.getSession(sessionId)!==session||!session.isAlive()||session.isRunning())throw new ScheduledExecutionBlocked();
      return submit(session);
    });
    return {ok:true};
  }catch(error){return {ok:false,reason:error instanceof Error?error.message:String(error),...(error instanceof ScheduledExecutionBlocked?{blocked:true}:error instanceof ScheduledPromptOutcomeUncertain?{uncertain:true}:{})};}
}

/** Team-specific approvals/nudges must carry the real team scope. */
export async function defaultDeliver(sessionId:string,message:string,teamName?:string):Promise<DeliveryResult>{
  if(!teamName)return {ok:false,reason:"缺少已核对的团队投递身份"};
  const scope=await resolveScheduledSessionScope(sessionId);
  if(scope.kind!=="team"||!scope.lead||scope.teamName!==teamName)return {ok:false,blocked:true,reason:"负责人团队身份未确认"};
  return deliverVerifiedPrompt(sessionId,message,async()=>{
    await assertTeamExecutionAllowed(teamName,"auto-prompt",{sessionId});
    if(!await verifyAutoLead(teamName,sessionId))throw new ScheduledExecutionBlocked();
  },undefined,effect=>withScheduledSessionEffect(sessionId,scope,effect),()=>assertScheduledTeamFence(scope));
}

/** Ordinary Goal continuation has its own explicit entry; it cannot bypass
 * a team gate just because the original caller omitted teamName. */
export async function deliverScheduledSessionPrompt(sessionId:string,message:string,deps?:ScheduledPromptDeps,current:()=>boolean=()=>true):Promise<DeliveryResult>{
  const scope=await resolveScheduledSessionScope(sessionId);
  return deliverVerifiedPrompt(sessionId,message,async()=>{
    if(!current()||!await canContinueScheduledSession(sessionId,scope)||!current())throw new ScheduledExecutionBlocked();
  },deps,effect=>withScheduledSessionEffect(sessionId,scope,()=>{
    if(!current())throw new ScheduledExecutionBlocked();
    return effect();
  }),()=>{if(!current())throw new ScheduledExecutionBlocked();assertScheduledTeamFence(scope);});
}

async function defaultNotify(event: NotifyEvent): Promise<void> {
  try {
    const { notifySessionEvent } = await import("./web-push");
    await notifySessionEvent(event.sessionId, {
      kind: event.kind === "needs-human" || event.kind === "exhausted" ? "failed" : "attention",
      detail: event.detail,
      // 独立 tag：兜底提醒不能被随后真正的「会话完成」推送顶掉（两者同一 lead 会话）。
      tag: `teams-fallback:${event.sessionId}`,
    });
  } catch (error) {
    console.error("[teams-fallback] 通知用户失败:", error instanceof Error ? error.message : error);
  }
}

export function defaultSweepDeps(): SweepDeps {
  return {
    now: () => Date.now(),
    readState() {
      const filePath = unattendedSettingsPath();
      const file = readUnattendedFile(filePath, { strict: true });
      return { config: file.config, state: file.state, filePath };
    },
    writeState(state, filePath) {
      writeUnattendedState(state, filePath);
    },
    collect: () => collectUnattendedInput(),
    deliver: defaultDeliver,
    admit:verifyAutoLead,
    notify: defaultNotify,
    log: (message) => console.log(`[teams-fallback] ${message}`),
  };
}

/**
 * 跑一轮：读 → 决策 → 逐动作预记账 → 投递 → 回执。
 *
 * 落盘时机：每个动作先写自己的账本与待确认记录，再投递；收到明确回执后更新。
 * 投递失败 / 已耗尽重试的动作会写进 `state.manualNeeds` 并发通知，绝不静默放弃。
 */
// ── D3-2 防重入护栏 ──────────────────────────────────────────────────────────
// 一轮 sweep 的 deliver（lead 不在时走 startRpcSession 复活，且 send({type:"prompt"}) 要等
// 扩展绑定与 MCP 服务器连接——rpc-manager 的 prompt 先等 preflight 才返回）与 notify
// （web-push 逐设备串行网络发送）都可能超过 60s 的 tick 间隔——慢的是「复活 lead + 慢 MCP
// 等待 + 慢推送 + 多动作累积」，不是普通轮次时长。即使账本已逐动作落盘，重入也可能使用旧的决策快照；
// 同一进程只能有一个 sweep 执行。
// 与 lib/scheduled-tasks/scheduler.ts 的 ticking 同法：进行中直接跳过本 tick。
//
// 每个动作独立先落盘再投递。遇到重启或投递结果未知时，保留人工核对标记；
// 绝不因缺少回执而悄悄再发一次。未开始的其余动作不提前标成已处理。
let sweepInFlight = false;

export async function runUnattendedSweep(deps: SweepDeps = defaultSweepDeps()): Promise<SweepResult> {
  if (sweepInFlight) return { actions: 0, nudged: 0, failed: 0, notified: 0 };
  sweepInFlight = true;
  try {
    return await runUnattendedSweepOnce(deps);
  } finally {
    sweepInFlight = false;
  }
}

async function runUnattendedSweepOnce(deps: SweepDeps): Promise<SweepResult> {
  const { config, state, filePath } = deps.readState();
  const input = await deps.collect();
  const { actions, state: plannedState } = planUnattendedActions({
    now: deps.now(),
    config,
    awaitingPlans: input.awaitingPlans,
    failedAssignments: input.failedAssignments,
    state,
  });

  if (actions.length === 0) return { actions: 0, nudged: 0, failed: 0, notified: 0 };

  let nudged = 0;
  let failed = 0;
  let notified = 0;
  let processed = 0;

  for (const candidate of actions) {
    // The initial sweep only selects candidates. A slow earlier delivery may
    // outlive a human approval, plan edit, lead change or settings update.
    // Refresh the authoritative input before admitting each candidate, then
    // read the latest settings/ledger after that asynchronous collection.
    if (!deps.readState().config.enabled) break;
    const freshInput = await deps.collect();
    const current = deps.readState();
    if (!current.config.enabled) break;
    const fresh = planUnattendedActions({
      now: deps.now(),
      config: current.config,
      awaitingPlans: freshInput.awaitingPlans,
      failedAssignments: freshInput.failedAssignments,
      state: current.state,
    });
    const action = fresh.actions.find((item) => {
      if (item.kind !== candidate.kind || item.teamName !== candidate.teamName
        || item.sessionId !== candidate.sessionId) return false;
      if (item.kind === "nudge-approval" && candidate.kind === "nudge-approval") {
        return item.planId === candidate.planId && item.revision === candidate.revision;
      }
      if (item.kind === "nudge-approval" || candidate.kind === "nudge-approval") return false;
      return item.ticketId === candidate.ticketId
        && fresh.state.failureNudges[item.ticketId]?.lastAssignmentId
          === plannedState.failureNudges[candidate.ticketId]?.lastAssignmentId;
    });
    // New or changed work is left for a subsequent sweep. Never persist or
    // dispatch stale work just because it was eligible at the start.
    if (!action) continue;
    if(deps.admit && !await deps.admit(action.teamName,action.sessionId))continue;
    const key = nudgeKey(action);
    const previousNeed = current.state.manualNeeds?.[key];
    const checkpoint: UnattendedState = {
      ...current.state,
      approvalNudges: { ...current.state.approvalNudges },
      failureNudges: { ...current.state.failureNudges },
      manualNeeds: { ...(current.state.manualNeeds ?? {}) },
    };
    if (action.kind === "nudge-approval") {
      if (checkpoint.approvalNudges[action.planId] === action.revision) continue;
      checkpoint.approvalNudges[action.planId] = action.revision;
    } else {
      const record = fresh.state.failureNudges[action.ticketId];
      if (!record || checkpoint.failureNudges[action.ticketId]?.lastAssignmentId === record.lastAssignmentId) continue;
      checkpoint.failureNudges[action.ticketId] = record;
    }
    const needs = checkpoint.manualNeeds!;
    if (action.kind === "notify-exhausted" || action.kind === "refresh-exhausted") {
      needs[key] = {
        at: deps.now(),
        reason: action.kind === "notify-exhausted" ? "失败已达自动重试上限"
          : `失败已达自动重试上限，之后又出现新的失败派活（累计 ${action.attempts} 次）`,
      };
      deps.writeState(checkpoint, filePath);
      processed += 1;
      if (action.kind === "notify-exhausted") {
        notified += 1;
        await deps.notify({ sessionId: action.sessionId, kind: "exhausted", detail: describeAction(action) });
      } else {
        deps.log(`台账刷新（${key}）：新失败 assignment，未重发通知`);
      }
      continue;
    }

    // Durable admission: the marker is deliberately a user-visible unresolved
    // item until a definite delivery response arrives. A process crash between
    // admission and acknowledgement cannot cause automatic duplicate dispatch.
    const pending = { at: deps.now(), reason: "自动提醒投递结果未确认，请核对 lead 会话后再处理" };
    needs[key] = pending;
    deps.writeState(checkpoint, filePath);
    processed += 1;
    let result: DeliveryResult;
    try {
      result = await deps.deliver(action.sessionId, action.prompt,action.teamName);
    } catch (error) {
      result = { ok: false, reason: `投递结果未确认：${error instanceof Error ? error.message : String(error)}` };
    }
    const latest = deps.readState().state;
    const manualNeeds = { ...(latest.manualNeeds ?? {}) };
    if (result.ok) {
      nudged += 1;
      // Do not resurrect a manually dismissed/replaced record.
      if (manualNeeds[key]?.at === pending.at && manualNeeds[key]?.reason === pending.reason) {
        if (previousNeed) manualNeeds[key] = previousNeed;
        else delete manualNeeds[key];
      }
    } else {
      failed += 1;
      manualNeeds[key] = { at: deps.now(), reason: result.reason ?? "投递失败" };
    }
    deps.writeState({ ...latest, manualNeeds }, filePath);
    // Notify only after the final ledger is durable, so a push failure cannot
    // cause the same model call to be sent again.
    if (result.ok) {
      await deps.notify({ sessionId: action.sessionId, kind: "nudged", detail: describeAction(action) });
    } else {
      deps.log(`提醒 lead 失败（${key}）：${result.reason ?? "未知原因"}`);
      await deps.notify({
        sessionId: action.sessionId,
        kind: "needs-human",
        detail: `${describeAction(action)}（自动提醒未能确认送达：${result.reason ?? "未知原因"}，需要你人工处理）`,
      });
    }
  }

  deps.log(`本轮动作 ${processed}：提醒成功 ${nudged}、失败 ${failed}、仅通知 ${notified}`);
  return { actions: processed, nudged, failed, notified };
}

// ─────────────────────────────────────────────────────────────────────────────
// 循环（服务端启动）
// ─────────────────────────────────────────────────────────────────────────────

export const UNATTENDED_SWEEP_INTERVAL_MS = 60_000;

interface SweepLoopHandle {
  stop(): void;
}

const LOOP_KEY = Symbol.for("pi-web:teams-unattended-loop");

/**
 * 并列启动一个小循环（不改 lib/scheduled-tasks/** 内部，也不占用用户的 Scheduled 列表）。
 * 幂等：重复调用返回同一个句柄。timer unref，不拖住进程退出。
 */
export function startUnattendedSweepLoop(intervalMs = UNATTENDED_SWEEP_INTERVAL_MS): SweepLoopHandle {
  const holder = globalThis as unknown as Record<symbol, SweepLoopHandle | undefined>;
  const existing = holder[LOOP_KEY];
  if (existing) return existing;

  const timer = setInterval(() => {
    void runUnattendedSweep().catch((error) => {
      console.error("[teams-fallback] 扫描失败:", error instanceof Error ? error.message : error);
    });
  }, intervalMs);
  timer.unref?.();

  const handle: SweepLoopHandle = {
    stop() {
      clearInterval(timer);
      holder[LOOP_KEY] = undefined;
    },
  };
  holder[LOOP_KEY] = handle;
  return handle;
}
