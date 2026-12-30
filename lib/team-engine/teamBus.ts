/**
 * 团队邮箱总线（TeamBus）—— 进程级消息投递、合并唤醒与回执。
 *
 * 已修复：
 * - A5: 导出 peekBus / hasBus / dropBus。
 * - A9: parked / aborted 成员被 team_message 复活成功后，立即调度唤醒投递触发复活的那条消息
 *       （人类优先立即 #flush，否则 #scheduleWake），消息不再滞留邮箱。
 * - 支持群组寻址 `@idle`（向所有 idle/parked 且未熔断的非 lead 成员发送）。
 */
import { lstat } from "node:fs/promises";
import {
  readUnreadMessages,
  readDeliverableMessages,
  reserveMailboxWake,
  settleMailboxWake,
  writeToMailbox,
  claimMailboxMessages,
  formatTeammateMessages,
  createMailboxMessageId,
  type TeammateMessage,
} from "./teammateMailbox";
import {
  getDispatchQuietWindowMs,
  getDispatchMaxWaitMs,
  getMaxUnread,
  isHumanPriorityEnabled,
  HUMAN_SENDER_NAME,
  TEAM_LEAD_NAME,
} from "./constants";
import type { MemberRunHandle, TeamHost } from "./teamHost";
import { teamExecutionDecision } from "./teamExecutionGate";
import { getTeamDir } from "./teamHelpers";
import { withTeamExecutionReservation } from "./teamExecutionReservations";
import {captureMailboxDirectoryScope,captureOrdinaryMailboxScope,verifyMailboxDirectoryScope,verifyOrdinaryMailboxScope,
  type MailboxDirectoryScope,type OrdinaryMailboxScope} from "./ordinaryMailboxScope";
import type { MemberLifecycleEntry, MemberLifecycleStatus } from "./teamLifecycle";

export type DeliveryOutcome = "injected" | "woken" | "revived" | "buffered" | "failed";

export interface DeliveryReceipt {
  to: string;
  messageId: string;
  outcome: DeliveryOutcome;
  error?: string;
  targets?: Array<{ to: string; outcome: DeliveryOutcome; error?: string }>;
}

export interface BusSendGuard {
  assertCurrent(phase: "effect" | "receipt"): Promise<void>;
  /** Original runtime epoch, independent of legitimate generation changes.
   * Live settlement uses it; historical receipt lookup must not. */
  assertRuntimeCurrent?():Promise<void>;
  strictTarget: boolean;
  expectedSessionId?: string | null;
  expectedGeneration?: number | null;
  expectedStatus?: string | null;
}

export interface BusSendOptions {
  from: string;
  to: string;
  body: string;
  summary?: string;
  progress?: boolean;
  guard?: BusSendGuard;
}

export interface BusWaitFilter {
  from?: string;
  directOnly?: boolean;
  repliesFrom?: readonly string[];
}

export interface BusWaitMessage {
  id: string;
  from: string;
  body: string;
  summary?: string;
  ts: number;
}

export interface BusContext {
  host(): TeamHost;
  lifecycle(): {
    get(name: string): Promise<{ sessionId?: string; status: MemberLifecycleStatus; circuitBroken?: boolean; generation?: number; executionId?:string } | undefined>;
    ensureLive(name: string, options?: { resetCircuit?: boolean }): Promise<MemberLifecycleEntry>;
    markIdle(name: string): Promise<unknown>;
  };
  teamName(): string | undefined;
  self(): string;
  members(): Promise<string[]>;
}

interface SendMark {
  ts: number;
  seq: number;
}

interface WaitScope {
  team:string;
  dir:string;
  assertCurrent:()=>Promise<void>;
}
interface BusWaiter {
  filter: BusWaitFilter;
  scope:WaitScope;
  resolve: (message: BusWaitMessage) => void;
  cancel: (reason:Error) => void;
}

type WakeOutcome="woken"|"buffered"|"uncertain";
interface OrdinaryWakeScope{
  mailbox:OrdinaryMailboxScope;
  sessionId:string;
  generation:number|null;
  status:MemberLifecycleStatus;
  executionId:string|null;
  key:string;
}
interface FlushReceipt{scopeKey:string;outcome:WakeOutcome;messageIds:string[]}
interface PendingDispatch {
  firstAt: number;
  timer: NodeJS.Timeout;
  scopeKey:string;
}

export function busWaitAccepts(
  filter: BusWaitFilter,
  message: { from: string; progress?: boolean; broadcast?: boolean },
): boolean {
  if (filter.from !== undefined && message.from !== filter.from) return false;
  if (!filter.directOnly || (!message.broadcast && !message.progress)) return true;
  return !message.progress && (filter.repliesFrom?.includes(message.from) ?? false);
}

export class TeamBus {
  readonly #ctx: BusContext;
  readonly #waiters = new Map<string, BusWaiter[]>();
  readonly #lastSent = new Map<string, Map<string, SendMark>>();
  readonly #lastDirect = new Map<string, Map<string, SendMark>>();
  readonly #lastProgress = new Map<string, Map<string, SendMark>>();
  readonly #lastJobReply = new Map<string, Map<string, SendMark>>();
  readonly #pending = new Map<string, PendingDispatch>();
  readonly #flushes = new Map<string, Promise<FlushReceipt>>();
  // Bounded in-memory acknowledgement aid for overlapping human sends.
  // Durable held markers (not this cache) prevent unknown host replay.
  readonly #lastFlushReceipt=new Map<string,FlushReceipt>();
  readonly #finishListeners = new Set<(handle: MemberRunHandle) => void>();
  #seq = 0;
  #disposed = false;

  constructor(ctx: BusContext) {
    this.#ctx = ctx;
  }

  onFinish(listener: (handle: MemberRunHandle) => void): () => void {
    this.#finishListeners.add(listener);
    return () => this.#finishListeners.delete(listener);
  }

  #record(table: Map<string, Map<string, SendMark>>, from: string, to: string, mark: SendMark): void {
    let sent = table.get(from);
    if (!sent) {
      sent = new Map();
      table.set(from, sent);
    }
    if ((sent.get(to)?.seq ?? 0) < mark.seq) sent.set(to, mark);
  }

  recordReply(from: string, to: string): void {
    this.#record(this.#lastJobReply, from, to, { ts: Date.now(), seq: ++this.#seq });
  }

  unansweredSends(from: string, sinceSeq: number): Array<{ to: string; sentAt: number; promised: boolean }> {
    const sends = this.#lastDirect.get(from);
    if (!sends) return [];
    const unanswered: Array<{ to: string; sentAt: number; promised: boolean }> = [];
    for (const [to, sent] of sends) {
      if (sent.seq < sinceSeq) continue;
      const after = (table: Map<string, Map<string, SendMark>>) => (table.get(to)?.get(from)?.seq ?? 0) > sent.seq;
      const promised = after(this.#lastProgress);
      if (after(this.#lastSent) || (!promised && after(this.#lastJobReply))) continue;
      unanswered.push({ to, sentAt: sent.ts, promised });
    }
    return unanswered;
  }

  cursor(): number {
    return this.#seq;
  }

  #aggregateOutcome(targets: Array<{ to: string; outcome: DeliveryOutcome; error?: string }>): DeliveryOutcome {
    if (targets.length === 0) return "failed";
    if (targets.some((t) => t.outcome === "failed")) return "failed";
    if (targets.some((t) => t.outcome === "buffered")) return "buffered";
    if (targets.some((t) => t.outcome === "revived")) return "revived";
    if (targets.some((t) => t.outcome === "injected")) return "injected";
    return "woken";
  }

  async send(options: BusSendOptions): Promise<DeliveryReceipt> {
    if(this.#disposed)throw Error("团队邮箱已关闭。");
    if (options.guard) return this.#sendGuarded(options, options.guard);
    const team=this.#ctx.teamName();
    let scope:MailboxDirectoryScope;
    try{
      if(!team)throw Error("Missing team identity");
      scope=await captureMailboxDirectoryScope(team);
      await this.#assertDirectory(scope,false);
    }catch{return {to:options.to,messageId:createMailboxMessageId(),outcome:"failed",error:"无法核对团队邮箱身份，未发出消息。"};}
    return this.#sendOrdinary(options,scope);
  }

  async #assertDirectory(scope:MailboxDirectoryScope,requireRuntime:boolean){
    if(this.#disposed||this.#ctx.teamName()!==scope.team)throw Error("Team mailbox scope retired");
    await verifyMailboxDirectoryScope(scope,requireRuntime);
    if(this.#disposed||this.#ctx.teamName()!==scope.team)throw Error("Team mailbox scope retired");
  }
  async #assertMailbox(scope:OrdinaryMailboxScope,requireRuntime:boolean){
    if(this.#disposed||this.#ctx.teamName()!==scope.team)throw Error("Team mailbox scope retired");
    await verifyOrdinaryMailboxScope(scope,requireRuntime);
    if(this.#disposed||this.#ctx.teamName()!==scope.team)throw Error("Team mailbox scope retired");
  }
  async #sendOrdinary(options:BusSendOptions,origin:MailboxDirectoryScope):Promise<DeliveryReceipt>{
    await this.#assertDirectory(origin,false);
    if (options.to === "*") {
      const members = await this.#ctx.members();
      const targets: Array<{ to: string; outcome: DeliveryOutcome; error?: string }> = [];
      for (const member of members) {
        if (member === options.from) continue;
        const receipt = await this.#sendOrdinary({ ...options, to: member },origin);
        targets.push({ to: member, outcome: receipt.outcome, ...(receipt.error ? { error: receipt.error } : {}) });
      }
      const outcome = this.#aggregateOutcome(targets);
      return {
        to: "*",
        messageId: `broadcast-${++this.#seq}`,
        outcome,
        targets,
        ...(outcome === "failed" ? { error: targets.find((t) => t.outcome === "failed")?.error } : {}),
      };
    }

    if (options.to === "@idle") {
      const members = await this.#ctx.members();
      const targets: Array<{ to: string; outcome: DeliveryOutcome; error?: string }> = [];
      for (const member of members) {
        if (member === options.from || member === TEAM_LEAD_NAME) continue;
        const entry = await this.#ctx.lifecycle().get(member);
        if (!entry || entry.circuitBroken) continue;
        if (entry.status !== "idle" && entry.status !== "parked") continue;
        const receipt = await this.#sendOrdinary({ ...options, to: member },origin);
        targets.push({ to: member, outcome: receipt.outcome, ...(receipt.error ? { error: receipt.error } : {}) });
      }
      if (targets.length === 0) {
        return {
          to: "@idle",
          messageId: `group-idle-${++this.#seq}`,
          outcome: "buffered",
          targets: [],
          error: "当前没有可投递的空闲成员。",
        };
      }
      const outcome = this.#aggregateOutcome(targets);
      return {
        to: "@idle",
        messageId: `group-idle-${++this.#seq}`,
        outcome,
        targets,
        ...(outcome === "failed" ? { error: targets.find((t) => t.outcome === "failed")?.error } : {}),
      };
    }

    const scope=await captureOrdinaryMailboxScope(origin,options.to);
    const messageId=createMailboxMessageId();
    const mark: SendMark = { ts: Date.now(), seq: ++this.#seq };
    const isDirect = !options.progress && options.to !== "*";

    // 1) 正在等待的收件人直接取走。
    const admission=await teamExecutionDecision(scope.team,"waiter",{name:options.to},scope.dir);
    if(!admission.allowed&&!admission.bufferable)return {to:options.to,messageId,outcome:"failed",error:admission.reason};
    const delivered = admission.allowed && await this.#deliverMatchingWaiter(options.to,{from:options.from,progress:options.progress},{
      id:messageId,from:options.from,body:options.body,summary:options.summary,ts:mark.ts,
    },()=>this.#assertMailbox(scope,true));
    if (delivered) {
      if (options.progress) this.#record(this.#lastProgress, options.from, options.to, mark);
      else {
        this.#record(this.#lastSent, options.from, options.to, mark);
        if (isDirect) this.#record(this.#lastDirect, options.from, options.to, mark);
      }
      return { to: options.to, messageId, outcome: "injected" };
    }

    // 2) 落盘。
    if(this.#disposed)throw Error("团队邮箱已关闭。");
    const persisted = await writeToMailbox(
      options.to,
      {
        id:messageId,
        from: options.from,
        text: options.body,
        summary: options.summary,
        timestamp: new Date(mark.ts).toISOString(),
      },
      scope.team,
      {assertCurrent:async()=>{
        await this.#assertMailbox(scope,false);
        const gate=await teamExecutionDecision(scope.team,"waiter",{name:options.to},scope.dir);
        if(!gate.allowed&&!gate.bufferable)throw Error(gate.reason);
        await this.#assertMailbox(scope,false);
      }},
    );
    if (!persisted) {
      const unread = await readUnreadMessages(options.to, scope.team).catch(() => []);
      const limit = getMaxUnread();
      const full = limit > 0 && unread.length >= limit;
      return {
        to: options.to,
        messageId,
        outcome: "failed",
        error: full
          ? `收件人 ${options.to} 的未读已达上限 ${limit} 条，消息被拒投（背压）。等它处理完未读再发。`
          : `收件人 ${options.to} 的邮箱暂不可写（可能被锁住）。`,
      };
    }

    // 3) 判定投递结果并调度唤醒。暂停期间邮件仅落盘，不交给 waiter 或宿主。
    await this.#assertMailbox(scope,false);
    if(!admission.allowed)return {to:options.to,messageId,outcome:"buffered",error:admission.reason};
    const effect=await teamExecutionDecision(scope.team,"wake",{name:options.to},scope.dir);
    if(!effect.allowed)return {to:options.to,messageId,outcome:"buffered",error:effect.reason};
    try{await this.#assertMailbox(scope,true);}
    catch{await this.#assertMailbox(scope,false);return {to:options.to,messageId,outcome:"buffered",error:"运行时代际已变化；消息已落盘，未唤醒。"};}
    const entry = await this.#ctx.lifecycle().get(options.to);
    await this.#assertMailbox(scope,false);
    const wakeAllowed=async()=>{
      try{await this.#assertMailbox(scope,true);return true;}
      catch{await this.#assertMailbox(scope,false);return false;}
    };
    if(!await wakeAllowed())return {to:options.to,messageId,outcome:"buffered",error:"运行时代际已变化；消息已落盘，未唤醒。"};
    let outcome: DeliveryOutcome;
    let error: string | undefined;
    if (!entry) {
      outcome = "buffered";
      error = `成员 ${options.to} 尚未登记运行态；消息已落盘，待其会话恢复后 drain。`;
    } else if (entry.status === "parked" || entry.status === "aborted") {
      // A9 修复：复活成功后立即投递触发复活的那条消息，不再滞留邮箱。
      const reviveGuard=async()=>{
        await this.#assertMailbox(scope,true);
        const gate=await teamExecutionDecision(scope.team,"revive",{name:options.to,sessionId:entry.sessionId},scope.dir);
        if(!gate.allowed)throw Error(gate.reason);
        const current=await this.#ctx.lifecycle().get(options.to);
        if(!current||current.sessionId!==entry.sessionId||current.generation!==entry.generation||current.status!==entry.status)
          throw Error("Mailbox revival target changed");
        await this.#assertMailbox(scope,true);
      };
      const revivedResult=await withTeamExecutionReservation(scope.dir,reviveGuard,()=>this.#revive(options.to));
      await this.#assertMailbox(scope,false);
      if (revivedResult.entry) {
        outcome = "revived";
        if (revivedResult.entry.sessionId) {
          if (this.#isHumanPriority(options)) {
            const flushed=await this.#flush(this.#wakeScope(scope,revivedResult.entry),messageId);
            await this.#assertMailbox(scope,false);
            if(flushed==="buffered"){outcome="buffered";error="成员已恢复，但消息仍在邮箱等待投递。";}
            if(flushed==="uncertain")throw Error("成员唤醒或邮箱回执待人工核对，未自动重发。");
          } else {
            this.#scheduleWake(this.#wakeScope(scope,revivedResult.entry));
            outcome="buffered";error="成员已恢复；消息已落盘，等待合并唤醒确认。";
          }
        }
      } else {
        outcome = "buffered";
        error = `成员 ${options.to} 处于 ${entry.status} 且复活失败（${revivedResult.error ?? "未知原因"}）；消息已落盘。`;
      }
    } else if (entry.sessionId) {
      outcome = "woken";
      if(this.#isHumanPriority(options)){
        const flushed=await this.#flush(this.#wakeScope(scope,entry),messageId);
        await this.#assertMailbox(scope,false);
        if(flushed==="buffered"){outcome="buffered";error="消息已落盘，当前未确认唤醒。";}
        if(flushed==="uncertain")throw Error("成员唤醒或邮箱回执待人工核对，未自动重发。");
      }else{
        this.#scheduleWake(this.#wakeScope(scope,entry));
        outcome="buffered";error="消息已落盘，等待合并唤醒确认。";
      }
    } else {
      outcome = "buffered";
      error = `成员 ${options.to} 无活跃会话 ID；消息已落盘，待其恢复后 drain。`;
    }

    if (options.progress) this.#record(this.#lastProgress, options.from, options.to, mark);
    else {
      this.#record(this.#lastSent, options.from, options.to, mark);
      if (isDirect) this.#record(this.#lastDirect, options.from, options.to, mark);
    }
    return { to: options.to, messageId, outcome, ...(error ? { error } : {}) };
  }

  /** Guarded manual assignment delivery. The same scoped message ID is
   * persisted and claimed; no delayed flush over a reusable inbox path.
   * Strict target mode does not inject into unscoped name-only waiters or
   * revive parked/unknown workers as a side effect of task assignment. */
  async #sendGuarded(options: BusSendOptions, guard: BusSendGuard): Promise<DeliveryReceipt> {
    if (options.to === "*" || options.to === "@idle") throw Error("Guarded delivery requires a direct recipient");
    const teamName=this.#ctx.teamName();
    if(!teamName)throw Error("Guarded delivery requires a team identity");
    const verify=async(phase:"effect"|"receipt")=>{
      if(this.#disposed||this.#ctx.teamName()!==teamName)throw Error("Team bus was retired");
      await guard.assertCurrent(phase);
      if(phase==="receipt")await guard.assertRuntimeCurrent?.();
      if(this.#disposed||this.#ctx.teamName()!==teamName)throw Error("Team bus identity changed");
    };
    // Keep one registered admission through mailbox persistence, wake hold,
    // actual host call, and final durable claim. A controller that drains
    // this team can see an in-flight/cancelled settlement, not merely a
    // host Promise that returned while its mailbox is still unresolved.
    return withTeamExecutionReservation<DeliveryReceipt>(getTeamDir(teamName),()=>verify("effect"),async assertEpoch=>{
      const effectGuard=async()=>{assertEpoch();await verify("effect");assertEpoch();};
      const receiptGuard=async()=>{assertEpoch();await verify("receipt");assertEpoch();};
      const messageId=createMailboxMessageId();
      const mark:SendMark={ts:Date.now(),seq:++this.#seq};
      const record=()=>{
        if(options.progress)this.#record(this.#lastProgress,options.from,options.to,mark);
        else{
          this.#record(this.#lastSent,options.from,options.to,mark);
          this.#record(this.#lastDirect,options.from,options.to,mark);
        }
      };
      // Compatible legacy callers may still inject into a waiter, only
      // after this exact original epoch and the waiter's scope are checked.
      if(!guard.strictTarget){
        const injected=await this.#deliverMatchingWaiter(options.to,{from:options.from,progress:options.progress},
          {id:messageId,from:options.from,body:options.body,summary:options.summary,ts:mark.ts},effectGuard);
        if(injected){await receiptGuard();record();return {to:options.to,messageId,outcome:"injected"};}
      }
      const message:TeammateMessage={id:messageId,from:options.from,text:options.body,summary:options.summary,
        timestamp:new Date(mark.ts).toISOString(),read:false};
      const persisted=await writeToMailbox(options.to,message,teamName,{assertCurrent:effectGuard});
      if(!persisted)return {to:options.to,messageId,outcome:"failed",error:"收件箱已满，消息未投递。"};
      await effectGuard();
      let entry=await this.#ctx.lifecycle().get(options.to);
      let revived=false;
      if(!guard.strictTarget&&entry&&(entry.status==="parked"||entry.status==="aborted")){
        // Legacy revival rejection may have started a worker. Preserve
        // uncertainty rather than attempting another host operation.
        await effectGuard();
        entry=await this.#ctx.lifecycle().ensureLive(options.to);
        await receiptGuard();
        revived=!!entry;
      }
      const confirmedSession=entry?.sessionId;
      if(!entry||!confirmedSession||!["idle","running"].includes(entry.status)||
        (guard.strictTarget&&(confirmedSession!==guard.expectedSessionId||entry.generation!==guard.expectedGeneration||entry.status!==guard.expectedStatus))){
        await receiptGuard();record();
        return {to:options.to,messageId,outcome:"buffered",error:"邮件已落盘，未确认当前成员可唤醒。"};
      }
      // Snapshot the exact observed host target before crossing the wake
      // admission. Receipt checks permit its legitimate activity-generation
      // change, never a different session or execution.
      const target={sessionId:confirmedSession,generation:entry.generation,status:entry.status,executionId:entry.executionId??null};
      const verifyTarget=async(phase:"effect"|"receipt")=>{
        const gate=phase==="effect"?effectGuard:receiptGuard;
        await gate();
        const current=await this.#ctx.lifecycle().get(options.to);
        if(!current||current.sessionId!==target.sessionId||(current.executionId??null)!==target.executionId||
          (phase==="effect"&&(current.generation!==target.generation||current.status!==target.status)))throw Error("Guarded mailbox host target changed");
        await gate();
      };
      const wakeGuard=()=>verifyTarget("effect"),settlementGuard=()=>verifyTarget("receipt");
      await wakeGuard();
      // Only this exact persisted message receives a durable wake admission.
      const held=await reserveMailboxWake(options.to,teamName,[message],effectGuard);
      if(held.messages.length!==1)throw Error("Guarded message wake admission changed");
      await wakeGuard();
      const woke=await this.#ctx.host().wake({sessionId:confirmedSession,text:formatTeammateMessages(held.messages),teamName,agentName:options.to});
      if(woke!==true&&woke!==false)throw Error("Guarded host wake receipt unknown");
      await settlementGuard();
      if(!await settleMailboxWake(options.to,teamName,held,woke,receiptGuard))throw Error("Guarded message wake receipt could not be reconciled");
      await settlementGuard();record();
      return woke?{to:options.to,messageId,outcome:revived?"revived":"woken"}
        :{to:options.to,messageId,outcome:"buffered",error:"邮件已落盘，宿主未确认唤醒。"};
    });
  }

  async #revive(to: string): Promise<{ entry: MemberLifecycleEntry | null; error?: string }> {
    try {
      const entry = await this.#ctx.lifecycle().ensureLive(to);
      return { entry };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (process.env.PI_TEAM_DEBUG) console.error(`[team-engine:bus] 复活 ${to} 失败: ${msg}`);
      return { entry: null, error: msg };
    }
  }

  /** Scope wait consumption to a real directory and, when available, the
   * actual calling worker session. Reads never authorize a mailbox claim. */
  async #waitScope(agentName:string,signal?:AbortSignal,expectedSessionId?:string):Promise<WaitScope>{
    const available=()=>{
      if(this.#disposed)throw Error("团队邮箱已关闭。");
      if(signal?.aborted)throw Error("等待被中止。");
    };
    available();
    const team=this.#ctx.teamName();
    if(!team)throw Error("无法核对团队邮箱身份。");
    const dir=getTeamDir(team),first=await lstat(dir);
    if(!first.isDirectory()||first.isSymbolicLink())throw Error("无法核对团队邮箱身份。");
    const observed=await this.#ctx.lifecycle().get(agentName);
    if(expectedSessionId&&observed?.sessionId&&observed.sessionId!==expectedSessionId)throw Error("团队成员会话已变化。");
    if(expectedSessionId!==undefined&&(!expectedSessionId||expectedSessionId==="unknown-session"))throw Error("无法核对团队成员会话。");
    const sessionId=expectedSessionId??observed?.sessionId;
    const directory=async()=>{
      available();
      const current=await lstat(dir);
      if(this.#ctx.teamName()!==team||!current.isDirectory()||current.isSymbolicLink()||current.dev!==first.dev||current.ino!==first.ino)
        throw Error("团队邮箱身份已变化。");
      available();
    };
    const assertCurrent=async()=>{
      await directory();
      // Use the gate's existing concrete-session wake proof without
      // invoking a host wake. Name-only legacy waits remain directory-bound.
      const decision=await teamExecutionDecision(team,sessionId?"wake":"waiter",{name:agentName,...(sessionId?{sessionId}:{})},dir);
      if(!decision.allowed)throw Error(decision.reason);
      await directory();
    };
    await assertCurrent();
    return {team,dir,assertCurrent};
  }

  async wait(
    agentName: string,
    filter: BusWaitFilter,
    timeoutMs: number,
    signal?: AbortSignal,
    options: { drainPending?: boolean;expectedSessionId?:string } = {},
  ): Promise<BusWaitMessage | null> {
    const scope=await this.#waitScope(agentName,signal,options.expectedSessionId);
    if (options.drainPending !== false) {
      const pending = await this.#drain(agentName, filter,scope);
      if (pending) return pending;
    }
    // Abort/retirement while the asynchronous inbox read ran must not
    // register a fresh waiter or leave an unreferenced unresolved Promise.
    await scope.assertCurrent();
    if(this.#disposed||signal?.aborted)throw Error("团队邮箱已关闭或等待被中止。");
    return new Promise<BusWaitMessage | null>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        this.#removeWaiter(agentName, waiter);
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };
      const waiter: BusWaiter = {
        filter,scope,
        resolve: (message) => {cleanup();resolve(message);},
        cancel: (reason) => {cleanup();reject(reason);},
      };
      if (signal) {
        onAbort = () => waiter.cancel(Error("等待被中止。"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {cleanup();resolve(null);}, timeoutMs);
        timer.unref?.();
      }
      let list = this.#waiters.get(agentName);
      if (!list) {
        list = [];
        this.#waiters.set(agentName, list);
      }
      list.push(waiter);
      if(signal?.aborted)waiter.cancel(Error("等待被中止。"));
    });
  }

  async #drain(agentName:string,filter:BusWaitFilter,scope:WaitScope):Promise<BusWaitMessage|null>{
    await scope.assertCurrent();
    const unread=await readDeliverableMessages(agentName,scope.team);
    const matched=unread.filter(message=>busWaitAccepts(filter,{from:message.from}));
    // The API returns exactly one message. Take at most one currently
    // eligible candidate under the same inbox lock, not a series of claims.
    // A competing waiter may win the first one without losing the rest.
    if(matched.length===0)return null;
    const claimed=await withTeamExecutionReservation(scope.dir,scope.assertCurrent,async()=>{
      const result=await claimMailboxMessages(agentName,scope.team,matched,scope.assertCurrent,1);
      if(result===undefined||result.length>1)throw Error("团队邮箱领取结果待人工核对。");
      await scope.assertCurrent();
      return result;
    });
    const first=claimed[0];
    if(first)return {id:first.id??`drain-${first.timestamp}`,from:first.from,body:first.text,summary:first.summary,ts:Date.parse(first.timestamp)||Date.now()};
    return null;
  }

  async #deliverMatchingWaiter(to:string,filter:{from:string;progress?:boolean},message:BusWaitMessage,extraGuard?:()=>Promise<void>):Promise<boolean>{
    const candidates=[...(this.#waiters.get(to)??[])].filter(waiter=>busWaitAccepts(waiter.filter,filter));
    for(const waiter of candidates){
      if(!this.#waiters.get(to)?.includes(waiter))continue;
      try{
        const delivered=await withTeamExecutionReservation(waiter.scope.dir,async()=>{
          await extraGuard?.();await waiter.scope.assertCurrent();
        },()=>{
          // Another send, timeout or abort may have settled the same waiter
          // during the directory/runtime awaits; claim it only once.
          if(this.#disposed||!this.#waiters.get(to)?.includes(waiter))return false;
          waiter.resolve(message);return true;
        });
        if(delivered)return true;
      }catch(error){
        if(this.#waiters.get(to)?.includes(waiter))waiter.cancel(error instanceof Error?error:Error("团队邮箱身份已变化。"));
        // A stale assignment scope cannot fall through to a new mailbox
        // effect just because the unscoped waiter was not eligible.
        await extraGuard?.();
      }
    }
    return false;
  }

  async deliverSyntheticReply(to:string,from:string,body:string,summary?:string):Promise<boolean>{
    return this.#deliverMatchingWaiter(to,{from},{id:`finish-${from}-${++this.#seq}`,from,body,summary,ts:Date.now()});
  }

  #removeWaiter(agentName: string, waiter: BusWaiter): void {
    const waiters = this.#waiters.get(agentName);
    if (!waiters) return;
    const index = waiters.indexOf(waiter);
    if (index !== -1) waiters.splice(index, 1);
    if (waiters.length === 0) this.#waiters.delete(agentName);
  }

  #isHumanPriority(options: BusSendOptions): boolean {
    return isHumanPriorityEnabled() && options.from === HUMAN_SENDER_NAME && !options.progress;
  }

  #wakeScope(mailbox:OrdinaryMailboxScope,entry:{sessionId?:string;generation?:number;status:MemberLifecycleStatus;executionId?:string}):OrdinaryWakeScope{
    if(!entry.sessionId)throw Error("Missing mailbox wake session");
    const evidence={mailbox,sessionId:entry.sessionId,generation:entry.generation??null,status:entry.status,executionId:entry.executionId??null};
    return {...evidence,key:JSON.stringify(evidence)};
  }

  async #assertWake(scope:OrdinaryWakeScope,phase:"effect"|"receipt"){
    const mailbox=scope.mailbox;
    await this.#assertMailbox(mailbox,true);
    const gate=await teamExecutionDecision(mailbox.team,"wake",{name:mailbox.recipient,sessionId:scope.sessionId},mailbox.dir);
    if(!gate.allowed)throw Error(gate.reason);
    const current=await this.#ctx.lifecycle().get(mailbox.recipient);
    if(!current||current.sessionId!==scope.sessionId||(current.executionId??null)!==scope.executionId||
      (phase==="effect"&&((current.generation??null)!==scope.generation||current.status!==scope.status)))throw Error("Mailbox worker scope changed");
    await this.#assertMailbox(mailbox,true);
  }

  #scheduleWake(scope:OrdinaryWakeScope):void{
    const to=scope.mailbox.recipient,quiet=getDispatchQuietWindowMs(),maxWait=getDispatchMaxWaitMs();
    const existing=this.#pending.get(to);
    if(existing)clearTimeout(existing.timer);
    const firstAt=existing?.scopeKey===scope.key?existing.firstAt:Date.now();
    const delay=Math.min(quiet,Math.max(0,maxWait-(Date.now()-firstAt)));
    const timer=setTimeout(()=>void this.#flush(scope),delay);
    timer.unref?.();
    this.#pending.set(to,{firstAt,timer,scopeKey:scope.key});
  }

  async #flush(scope:OrdinaryWakeScope,requestedMessageId?:string):Promise<WakeOutcome>{
    const {mailbox,sessionId,key}=scope,{recipient:to,team,dir}=mailbox;
    const scheduled=this.#pending.get(to);
    // A late stale timer must not cancel a newer incarnation/epoch timer.
    if(scheduled?.scopeKey===key){clearTimeout(scheduled.timer);this.#pending.delete(to);}
    const previous=this.#flushes.get(to);
    const result=(outcome:WakeOutcome,messageIds:string[]=[]):FlushReceipt=>({scopeKey:key,outcome,messageIds});
    const guard=()=>this.#assertWake(scope,"effect"),receiptGuard=()=>this.#assertWake(scope,"receipt");
    const flush=async():Promise<FlushReceipt>=>{
      let intentRecorded=false,ids:string[]=[];
      try{
        const prior=await previous;
        // An overlapping human flush may already have acknowledged or held
        // this exact message. A subsequent pause or another recipient's
        // success must not erase its unknown outcome or authorize replay.
        const known=requestedMessageId?[prior,this.#lastFlushReceipt.get(to)].find(record=>record?.scopeKey===key
          &&record.messageIds.includes(requestedMessageId)&&record.outcome!=="buffered"):undefined;
        if(known){
          if(known.outcome==="uncertain")return known;
          try{await this.#assertMailbox(mailbox,false);return known;}
          catch{return result("uncertain",[requestedMessageId!]);}
        }
        await guard();
        // One registered operation covers the durable marker, actual host
        // call and final receipt, including hosts without their own gate.
        // It is an admission reservation, not a global lock around awaits.
        return await withTeamExecutionReservation(dir,guard,async assertEffectEpoch=>{
          // A drain invalidates this already admitted token even if its
          // persistent gate later happens to look open again.
          const admissionGuard=async()=>{assertEffectEpoch();await guard();assertEffectEpoch();};
          const settlementGuard=async()=>{assertEffectEpoch();await receiptGuard();assertEffectEpoch();};
          const unread=await readDeliverableMessages(to,team);
          if(!unread.length)return result("buffered");
          ids=unread.flatMap(message=>message.id?[message.id]:[]);
          // Before any host effect, persist the exact held batch. A torn
          // admission may have persisted a marker; keep that result unknown.
          intentRecorded=true;
          const reservation=await reserveMailboxWake(to,team,unread,admissionGuard);
          ids=reservation.messages.flatMap(message=>message.id?[message.id]:[]);
          if(!reservation.messages.length)return result("buffered");
          await admissionGuard();
          const accepted=await this.#ctx.host().wake({
            sessionId,text:formatTeammateMessages(reservation.messages),teamName:team,agentName:to,
          });
          if(accepted!==true&&accepted!==false)throw Error("Host wake receipt unknown");
          await settlementGuard();
          if(!await settleMailboxWake(to,team,reservation,accepted,settlementGuard))throw Error("Mailbox wake receipt could not be reconciled");
          await settlementGuard();
          return result(accepted?"woken":"buffered",ids);
        });
      }catch(error){
        if(process.env.PI_TEAM_DEBUG)console.error(`[team-engine:bus] 合并派发给 ${to} 失败: ${error}`);
        return result(intentRecorded?"uncertain":"buffered",ids);
      }
    };
    // Serialize only this recipient's flushes. Other recipients and teams
    // proceed independently; no filesystem lock is held over the host call.
    const operation=flush();
    this.#flushes.set(to,operation);
    try{
      const receipt=await operation;
      if(!this.#disposed&&receipt.outcome!=="buffered"&&receipt.messageIds.length){
        this.#lastFlushReceipt.delete(to);
        this.#lastFlushReceipt.set(to,receipt);
        if(this.#lastFlushReceipt.size>128){
          const oldest=this.#lastFlushReceipt.keys().next().value;
          if(oldest!==undefined)this.#lastFlushReceipt.delete(oldest);
        }
      }
      return !requestedMessageId||receipt.messageIds.includes(requestedMessageId)?receipt.outcome:"buffered";
    }finally{if(this.#flushes.get(to)===operation)this.#flushes.delete(to);}
  }

  async notifyFinished(handle: MemberRunHandle, notify: string[]): Promise<void> {
    for (const who of notify) {
      if (who && who !== handle.sessionId) this.recordReply(handle.sessionId, who);
    }
    for (const listener of this.#finishListeners) {
      try {
        listener(handle);
      } catch {
        // 监听器异常不得打断
      }
    }
  }

  dispose(): void {
    this.#disposed = true;
    for (const pending of this.#pending.values()) clearTimeout(pending.timer);
    this.#pending.clear();
    this.#lastFlushReceipt.clear();
    // cancel removes from each list; iterate a snapshot so no waiter is
    // skipped and every caller settles even when its timeout was unlimited.
    for(const waiter of [...this.#waiters.values()].flat())waiter.cancel(Error("团队邮箱已关闭。"));
    this.#waiters.clear();
    this.#finishListeners.clear();
  }
}

const BUS_GLOBAL_KEY = "__piTeamBuses";

function busRegistry(): Map<string, TeamBus> {
  const store = globalThis as Record<string, unknown>;
  if (!(store[BUS_GLOBAL_KEY] instanceof Map)) {
    store[BUS_GLOBAL_KEY] = new Map<string, TeamBus>();
  }
  return store[BUS_GLOBAL_KEY] as Map<string, TeamBus>;
}

export function hasBus(teamName: string): boolean {
  const registry = (globalThis as Record<string, unknown>)[BUS_GLOBAL_KEY];
  return registry instanceof Map && registry.has(teamName);
}

export function peekBus(teamName: string): TeamBus | undefined {
  const registry = (globalThis as Record<string, unknown>)[BUS_GLOBAL_KEY];
  if (!(registry instanceof Map)) return undefined;
  return registry.get(teamName) as TeamBus | undefined;
}

export function getBus(teamName: string, ctx: BusContext): TeamBus {
  const registry = busRegistry();
  const existing = registry.get(teamName);
  if (existing) return existing;
  const created = new TeamBus(ctx);
  registry.set(teamName, created);
  return created;
}

export function dropBus(teamName: string): boolean {
  const registry = busRegistry();
  const existing = registry.get(teamName);
  if (!existing) return false;
  try {
    existing.dispose();
  } catch {
    // dispose 失败不阻止删键
  }
  return registry.delete(teamName);
}
