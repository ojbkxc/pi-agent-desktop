"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { reviveIdentityOf, reviveTargetOf, useTeamReviveActions, type TeamReviveActions } from "@/hooks/useTeamReviveActions";
import {createDirectRequestId,directReceipt,directScopeKey,directHeldState,directHeldOperation,setDirectHeld,subscribeDirectHeld,type DirectMode,type DirectReceipt} from "./direct-message-evidence";
import {decodeDirectMessageObservation} from "@/lib/team-contract/direct-message-receipt";
import { useI18n } from "@/hooks/useI18n";
import { useProgressiveReveal } from "@/hooks/useProgressiveReveal";
import { AppSelect } from "@/components/AppSelect";
import { MarkdownBody } from "@/components/MarkdownBody";
import { getTicketUrgency, type TicketUrgency } from "@/lib/agent-teams-task-layout";
import { deriveTicketHistory } from "@/lib/agent-teams-member-history";
import { formatDurationHuman } from "@/lib/format-units";
import { formatUpdatedTime } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/types";
import type {
  TeamWorkbenchSnapshot,
  WorkbenchMember,
  WorkbenchMessage,
} from "@/lib/agent-teams-swimlane";
import {
  identityAliases,
  parseMessageBody,
  rowDisplayText,
  type MessageBody,
} from "./agent-teams-feed-model";

/**
 * 票态（紧急度）→ 复用既有词条键：completed/running/failed 用 status，
 * blocked/available 用统计头（teams.stats.*）。绝不新增可视键。
 */
/**
 * 票态 → 词条键。**穷尽映射**，不写 `if` 链兜底。
 *
 * 旧实现是 `if/else` 尾兜 `teams.stats.available`：新增第 6 态 `assigned`（已派未开工）时
 * 只有画布与统计头跟上了，抽屉与成员检查器仍把它显示成「可认领」——正是这次收口要消灭的
 * 那个假承诺（成员侧根本没有 claim 工具）。`Record<TicketUrgency, string>` 让枚举再扩张时
 * **编译期就红**，不会静默错分。
 */
const TICKET_STATE_LABEL_KEY: Record<TicketUrgency, string> = {
  completed: "teams.status.completed",
  running: "teams.status.running",
  failed: "teams.status.failed",
  cancelled: "teams.stats.cancelled",
  settled: "teams.stats.settled",
  blocked: "teams.stats.blocked",
  assigned: "teams.stats.assigned",
  available: "teams.stats.available",
};

function ticketStateLabelKey(urgency: TicketUrgency): string {
  return TICKET_STATE_LABEL_KEY[urgency];
}

/** 成员状态（MemberStatus）→ 复用既有 teams.status.* 词条键。 */
function memberStateLabelKey(status: WorkbenchMember["status"]): string {
  return `teams.status.${status}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 身份别名匹配（移植 cc-haha memberMatchesIdentity）：成员 id 与 name 双别名，
// 同时认全名与 name@team 的短名——发送方/收件方/recipients 可能是任一形态。
// ─────────────────────────────────────────────────────────────────────────────

function memberAliases(member: WorkbenchMember): string[] {
  return [...identityAliases(member.id), ...identityAliases(member.name)];
}

function memberMatchesIdentity(member: WorkbenchMember, identity: string | undefined): boolean {
  if (!identity) return false;
  const aliases = identityAliases(identity);
  const own = memberAliases(member);
  return aliases.some((alias) => own.includes(alias));
}

/** 一条消息是否与该成员相关：收发任一侧命中，或为广播（to="*"）。 */
function relatedToMember(message: WorkbenchMessage, member: WorkbenchMember): boolean {
  return memberMatchesIdentity(member, message.from)
    || memberMatchesIdentity(member, message.to)
    || message.recipients.some((recipient) => memberMatchesIdentity(member, recipient))
    || message.to === "*";
}

/** ISO 时间 → 跟随应用语言的展示口径（与通信流一致：今天显示钟点，跨天相对）。 */
function formatMessageTime(timestamp: string, locale: Locale): string {
  const time = new Date(timestamp);
  return Number.isNaN(time.getTime()) ? "" : formatUpdatedTime(time.getTime(), locale);
}

// ─────────────────────────────────────────────────────────────────────────────
// 任务历史分组（cc-haha groupRunning / groupUpcoming / groupCompleted 语义）：
// 运行中 / 未开始（blocked + available）/ 失败 / 已完成。
// 失败票**不再**混进已完成分组，也不计入 completedCount——「完成」必须真的是完成，
// 否则「3/3 完成」里掺了失败票会误导读者的判断。
// ─────────────────────────────────────────────────────────────────────────────

type TaskGroup = "running" | "upcoming" | "failed" | "completed" | "cancelled" | "settled";

function ticketGroup(urgency: TicketUrgency): TaskGroup {
  if (urgency === "running") return "running";
  if (urgency === "failed") return "failed";
  if (urgency === "completed" || urgency === "cancelled" || urgency === "settled") return urgency;
  return "upcoming";
}

const TASK_GROUPS: ReadonlyArray<{ group: TaskGroup; labelKey: string }> = [
  { group: "running", labelKey: ticketStateLabelKey("running") },
  { group: "upcoming", labelKey: ticketStateLabelKey("available") },
  { group: "failed", labelKey: "teams.inspector.failed" },
  { group: "cancelled", labelKey: ticketStateLabelKey("cancelled") },
  { group: "settled", labelKey: ticketStateLabelKey("settled") },
  { group: "completed", labelKey: ticketStateLabelKey("completed") },
];

/** lastError 命中「上下文超限」的口径（pi 的报错原文含 "prompt is too long"）。 */
const CONTEXT_LIMIT_PATTERN = /prompt is too long/i;

/** 空快照常量：检查器未传历史时保持引用稳定，避免 useMemo 反复重算。 */
const EMPTY_SNAPSHOTS: TeamWorkbenchSnapshot[] = [];

// ─────────────────────────────────────────────────────────────────────────────
// 状态推导（移植 cc-haha currentStatusLabel / recoveryHint 的等价口径）：
// 只依据本仓真实字段（member.status / tickets / lastError），不编造倒计时。
// ─────────────────────────────────────────────────────────────────────────────

type WorkState = "working" | "idle" | "stopped" | "error";

function toWorkState(status: WorkbenchMember["status"]): WorkState {
  if (status === "running") return "working";
  if (status === "failed") return "error";
  if (status === "parked" || status === "aborted") return "stopped";
  // idle / completed / queued 都视为「当前无进行中的活」。
  return "idle";
}

type InspectorMessage = {
  message: WorkbenchMessage;
  body: MessageBody;
  /** sent=本成员发出，received=本成员收到。 */
  sent: boolean;
  /** 对端展示名（广播为 "*"，渲染时本地化）。 */
  peer: string;
};

export interface AgentTeamsMemberInspectorProps {
  snapshot: TeamWorkbenchSnapshot;
  member: WorkbenchMember;
  /** 该成员是否队长（名册首位）——队长不显示「打开会话」的空态文案差异。 */
  isLead: boolean;
  /** 返回成员列表（关闭检查器，回到通信流/导轨）。 */
  onBack: () => void;
  backToTask?: boolean;
  /** 打开该成员的会话（无会话时按钮禁用）。 */
  onOpenSession?: (sessionId: string) => void;
  /**
   * 可选：工作台历史快照（useTeamTimeline.snapshots）。提供时在任务行右侧显示每票耗时；
   * 缺省（或空）时不渲染耗时，行为与改动前一致。纯展示，不发起任何请求。
   */
  snapshots?: TeamWorkbenchSnapshot[];
  /** 可选：当前查看的历史帧下标（与 snapshots 配对，默认 -1 表示无历史）。 */
  selectedIndex?: number;
  /** 可选：所属团队目录名（提供且 isLive 时启用复活/熔断重置与直发消息/纠偏）。 */
  teamName?: string | null;
  /** 可选：是否处于实时模式（回放态禁用写操作）。 */
  isLive?: boolean;
  /** 可选：操作成功后通知上层刷新快照。 */
  onActionDone?: () => void;
  reviveActions?: TeamReviveActions;
}

/**
 * 成员检查器（C7）：点成员 → 右侧面板显示成员详情 + 执行历史（名下票，按运行中/未开始/
 * 已完成分组）+ 消息 + 「打开其会话」。可选接收 teamName/isLive 启用一键复活与人类直发/纠偏。
 */
export function AgentTeamsMemberInspector({
  snapshot,
  member,
  isLead,
  onBack,
  backToTask = false,
  onOpenSession,
  snapshots = EMPTY_SNAPSHOTS,
  selectedIndex = -1,
  teamName = null,
  isLive = false,
  onActionDone,
  reviveActions: sharedReviveActions,
}: AgentTeamsMemberInspectorProps) {
  const { t, locale } = useI18n();
  const mutationPending = useRef(false);
  const localReviveActions = useTeamReviveActions(snapshot, teamName, isLive && !sharedReviveActions);
  const reviveActions = sharedReviveActions ?? localReviveActions;
  const memberReceipt = reviveActions.receiptFor(member.id);
  const reviveFeedback = memberReceipt === "pending" ? t("teams.needsYou.revivePending")
    : memberReceipt === "acknowledged" ? t("teams.needsYou.reviveAcknowledged")
    : memberReceipt === "uncertain" ? t("teams.needsYou.reviveUnconfirmed") : null;
  const removalReceipt = reviveActions.removeReceiptFor(member);
  const removalKey = !isLead ? reviveActions.removalKey(member) : null;
  const [removeConfirmation, setRemoveConfirmation] = useState<string | null>(null);
  const removeOpener = useRef<HTMLButtonElement>(null);
  const removeCancel = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const [directMode, setDirectMode] = useState<DirectMode>("followup");
  const [directText, setDirectText] = useState("");
  const [directSending, setDirectSending] = useState(false);
  const [directFeedback, setDirectFeedback] = useState<{receipt:DirectReceipt;mode:DirectMode;actualMode?:DirectMode;recordedAt?:number}|null>(null);
  const [receiptChecking,setReceiptChecking]=useState(false);
  const [receiptHint,setReceiptHint]=useState<string|null>(null);
  const receiptController=useRef<AbortController|null>(null);
  const directIdentity=reviveIdentityOf(snapshot,teamName),directTarget=reviveTargetOf(member);
  const directScope=teamName&&directIdentity&&directTarget&&snapshot.members.filter(row=>row.id===member.id).length===1&&
    snapshot.members.filter(row=>row.name===member.name).length===1?{team:teamName,identity:directIdentity,target:directTarget}:null;
  const directKey=directScope?directScopeKey(directScope):null;
  const directContext=useRef({key:directKey,isLive});
  const draftKey=useRef(directKey);
  directContext.current={key:directKey,isLive};
  useEffect(()=>{draftKey.current=directKey;setDirectText("");setDirectMode("followup");setDirectFeedback(null);setReceiptHint(null);},[directKey]);
  useEffect(()=>()=>{receiptController.current?.abort();},[directKey,isLive]);
  const heldState=useSyncExternalStore(subscribeDirectHeld,()=>directHeldState(directKey),()=>null);
  const directHeld=heldState!==null;

  const confirmRemove = Boolean(removeConfirmation && removeConfirmation === removalKey && !directSending);
  useEffect(() => {
    if (removeConfirmation && !confirmRemove) {
      setRemoveConfirmation(null);
      if (document.activeElement === document.body) removeOpener.current?.focus({ preventScroll: true });
    }
  }, [removeConfirmation, confirmRemove]);
  useEffect(() => {
    // Prefer the safe cancel action when entering confirmation, but a fast
    // user may already have intentionally focused a different control.
    if (confirmRemove && (document.activeElement === removeOpener.current || document.activeElement === document.body)) {
      removeCancel.current?.focus();
    }
  }, [confirmRemove]);

  // 角色本地化：无词条回退原文（与 AgentTeamsView 同款，绝不把 key 渲染到界面）。
  const roleLabel = useMemo(() => {
    const key = `teams.role.${member.role}`;
    const label = t(key);
    return label === key ? member.role : label;
  }, [member.role, t]);

  // 执行历史：名下所有票（按创建时间 + id 自然序稳定排序）。
  const ticketHistory = useMemo(() => {
    const byId = new Map(snapshot.tickets.map((ticket) => [ticket.id, ticket]));
    return snapshot.tickets
      .filter((ticket) => ticket.ownerId === member.id)
      .map((ticket) => ({ ticket, urgency: getTicketUrgency(ticket, byId) }))
      .sort((a, b) => {
        const atA = a.ticket.createdAt || "";
        const atB = b.ticket.createdAt || "";
        if (atA !== atB) return atA < atB ? -1 : 1;
        return a.ticket.id.localeCompare(b.ticket.id, undefined, { numeric: true });
      });
  }, [snapshot.tickets, member.id]);

  const ticketById = useMemo(
    () => new Map(snapshot.tickets.map((ticket) => [ticket.id, ticket])),
    [snapshot.tickets],
  );

  // 消息：来自快照的消息投影（C6 新增字段），按身份别名匹配收发方向（含广播）。
  const messages = useMemo<InspectorMessage[]>(
    () => snapshot.messages
      .filter((message) => relatedToMember(message, member))
      .map((message): InspectorMessage => {
        const sent = memberMatchesIdentity(member, message.from);
        const recipient = message.to === "*" ? "*" : (message.recipients[0] ?? message.to);
        return {
          message,
          body: parseMessageBody(message),
          sent,
          peer: sent ? recipient : message.from,
        };
      })
      .sort((a, b) => (a.message.timestamp < b.message.timestamp ? -1 : a.message.timestamp > b.message.timestamp ? 1 : 0))
      .reverse(),
    [snapshot.messages, member],
  );

  // 渐进披露：消息长列表先挂载前 REVEAL_PAGE_SIZE 条，底部「显示更早」再翻页。
  const reveal = useProgressiveReveal(messages.length, member.id);
  const mountedMessages = messages.slice(0, reveal.limit);

  // 跨帧耗时：仅在提供了历史快照时才有值；无历史时为空 Map（不渲染耗时）。
  const historyByTicket = useMemo(
    () => deriveTicketHistory(snapshots, selectedIndex, member.id),
    [snapshots, selectedIndex, member.id],
  );

  // 模型列：空 / "inherit" = 继承队长模型；队长模型也未知时显示「模型未知」。
  const leadModel = (snapshot.members.find((candidate) => candidate.isLead)?.model ?? "").trim();
  const modelLabel = useMemo(() => {
    const own = (member.model ?? "").trim();
    if (own && own.toLowerCase() !== "inherit") return own;
    if (leadModel && leadModel.toLowerCase() !== "inherit") {
      return `${t("teams.inspector.modelInherited")} · ${leadModel}`;
    }
    return t("teams.inspector.modelUnknown");
  }, [member.model, leadModel, t]);

  // 上下文超限：pi 的 "prompt is too long" 不是普通故障，恢复提示要换成 /compact 指引，
  // 并优先于「停止/出错」的通用文案。
  const contextLimited = CONTEXT_LIMIT_PATTERN.test(member.lastError ?? "");

  const workState = toWorkState(member.status);
  const completedCount = ticketHistory.filter((entry) => ticketGroup(entry.urgency) === "completed").length;
  const runningTask = ticketHistory.find((entry) => entry.urgency === "running")?.ticket;
  const blockedTask = ticketHistory.find((entry) => entry.urgency === "blocked")?.ticket;
  const waitingDependency = blockedTask?.dependencies.find((dependencyId) => {
    const dependency = ticketById.get(dependencyId);
    return dependency !== undefined && dependency.status !== "ended";
  });

  const statusLabel = ((): string => {
    if (workState === "working") {
      return runningTask
        ? t("teams.inspector.status.executingTask", { task: runningTask.id })
        : t(memberStateLabelKey(member.status));
    }
    if (workState === "idle") {
      if (ticketHistory.length > 0 && completedCount === ticketHistory.length) {
        return t("teams.inspector.status.waitingForClose");
      }
      if (waitingDependency) {
        return t("teams.inspector.status.waitingForDependency", { task: waitingDependency });
      }
      return t("teams.inspector.status.waitingForTask");
    }
    // stopped / error：停在某张运行中的票上时点明「谁卡在哪张票」。
    return runningTask
      ? t("teams.inspector.status.stalledOnTask", {
          state: t(memberStateLabelKey(member.status)),
          task: runningTask.id,
        })
      : t(memberStateLabelKey(member.status));
  })();

  // 恢复提示：停止/出错时说明怎么恢复（错误原因另由 lastError 如实带出）。
  // 上下文超限优先于此：/compact 才是真正的出路，「发送消息或重启」会误导。
  const recoveryHint = contextLimited
    ? t("teams.inspector.contextLimitHint")
    : workState === "stopped"
      ? t("teams.inspector.status.stoppedHint")
      : workState === "error"
        ? t("teams.inspector.status.errorHint")
        : undefined;

  const canControlLive = Boolean(teamName && teamName === snapshot.team.id && isLive && !isLead
    && member.name !== "*" && member.name !== "@idle");
  const canRevive = canControlLive && !member.isLead && snapshot.members[0]?.id !== member.id
    && snapshot.members.filter(item => item.id === member.id).length === 1
    && snapshot.members.filter(item => item.name === member.name).length === 1
    && (member.circuitBroken || workState === "stopped" || workState === "error");
  const reviveScopeUnavailable = canRevive && (!reviveActions.available || !reviveTargetOf(member));

  const handleRevive = async (opener: HTMLButtonElement) => {
    if (!canRevive || reviveScopeUnavailable || !teamName || mutationPending.current || reviveActions.busy || memberReceipt || removalReceipt) return;
    mutationPending.current = true;
    try {
      const receipt = await reviveActions.revive(member);
      if (!receipt) return;
      if (document.activeElement === opener) backRef.current?.focus({ preventScroll: true });
      onActionDone?.();
    } finally {
      mutationPending.current = false;
    }
  };

  const handleRemove = async (opener: HTMLButtonElement) => {
    if (!canControlLive || !confirmRemove || !removeConfirmation || directSending || mutationPending.current) return;
    mutationPending.current = true;
    // Put focus on a surviving control before the confirmation region disappears.
    if (document.activeElement === opener) backRef.current?.focus({ preventScroll: true });
    try {
      const receipt = await reviveActions.remove(member, removeConfirmation);
      if (!receipt) return;
      setRemoveConfirmation(null);
      onActionDone?.();
    } finally {
      mutationPending.current = false;
    }
  };

  const handleSendDirect = async () => {
    const text=directText.trim();
    if(!canControlLive||!teamName||!directScope||!directKey||!reviveActions.available||!text||
      draftKey.current!==directKey||directHeldState(directKey)||mutationPending.current||reviveActions.busy||removalReceipt||confirmRemove)return;
    const key=directKey,scope=directScope,mode=directMode;
    const requestId=createDirectRequestId();
    if(!requestId){setDirectFeedback({receipt:"rejected",mode});return;}
    mutationPending.current=true;setDirectHeld(key,"pending",{clientRequestId:requestId,mode});
    setDirectSending(true);setDirectFeedback(null);setReceiptHint(null);
    let receipt:DirectReceipt="unknown",actualMode:DirectMode|undefined;
    try{
      const response=await fetch(`/api/teams/${encodeURIComponent(teamName)}/message`,{
        method:"POST",signal:AbortSignal.timeout(20_000),headers:{"content-type":"application/json"},
        body:JSON.stringify({to:member.name,text,mode,identity:scope.identity,target:scope.target,clientRequestId:requestId}),
      });
      const payload=await response.json().catch(()=>null);
      receipt=directReceipt(response.ok,payload,scope,requestId,mode);
      if(receipt!=="unknown"&&receipt!=="rejected")actualMode=payload.modeUsed;
    }catch{/* Transport errors are held; never retry or resend automatically. */}
    finally{
      setDirectHeld(key,receipt==="unknown"?"unknown":null);
      mutationPending.current=false;setDirectSending(false);
      if(directContext.current.key===key&&directContext.current.isLive){
        setDirectFeedback({receipt,mode,actualMode});
        if(receipt!=="unknown"&&receipt!=="rejected")setDirectText("");
        onActionDone?.();
      }
    }
  };

  const checkDirectReceipt=async()=>{
    if(!canControlLive||!directScope||!directKey||!reviveActions.available||directHeldState(directKey)!=="unknown"||receiptController.current)return;
    const key=directKey,operation=directHeldOperation(key);
    if(!operation)return;
    const request={...directScope,...operation};
    const controller=new AbortController();
    receiptController.current=controller;setReceiptChecking(true);setReceiptHint(null);
    const timeout=window.setTimeout(()=>controller.abort("timeout"),10_000);
    const stillCurrent=()=>directContext.current.key===key&&directContext.current.isLive&&directHeldState(key)==="unknown"
      &&directHeldOperation(key)?.clientRequestId===operation.clientRequestId&&directHeldOperation(key)?.mode===operation.mode;
    try{
      const query=new URLSearchParams({clientRequestId:request.clientRequestId,mode:request.mode,
        incarnationId:request.identity.incarnationId,leadSessionId:request.identity.leadSessionId,
        name:request.target.name,memberId:request.target.memberId,expectedSessionId:request.target.expectedSessionId??""});
      const response=await fetch(`/api/teams/${encodeURIComponent(request.team)}/message/receipt?${query}`,{
        method:"GET",cache:"no-store",signal:controller.signal});
      const observed=response.ok?decodeDirectMessageObservation(await response.json(),request):null;
      if(controller.signal.aborted||!stillCurrent())return;
      if(!observed){setReceiptHint("unavailable");return;}
      if(observed.state==="unconfirmed"){setReceiptHint(observed.reason);return;}
      // Only exact, original immutable acknowledgement resolves THIS held
      // draft. No send, wake, stop, or automatic retry is issued.
      setDirectHeld(key,null);setDirectText("");
      setDirectFeedback({receipt:observed.receipt.outcome,mode:operation.mode,actualMode:observed.receipt.modeUsed,recordedAt:observed.receipt.recordedAt});
    }catch{
      if(stillCurrent()&&(!controller.signal.aborted||controller.signal.reason==="timeout"))setReceiptHint("unavailable");
    }finally{
      window.clearTimeout(timeout);
      if(receiptController.current===controller){receiptController.current=null;setReceiptChecking(false);}
    }
  };

  return (
    <aside
      className="agent-teams-inspector"
      data-testid="agent-teams-member-inspector"
      data-member-id={member.id}
      data-team-incarnation-id={snapshot.team.incarnationId}
      data-member-state={member.status}
      aria-label={t("teams.inspector.heading")}
      style={{
        // 固定 380 在窄视口把左栏压到 ~200px；40vw 上限让它随视口收缩。
        width: "var(--agent-teams-inspector-width, min(380px, 40vw))",
        minWidth: 0,
        flex: "none",
        minHeight: 0,
        height: "100%",
        display: "flex",
        flexDirection: "column",
        borderLeft: "var(--hairline) solid var(--border)",
        background: "var(--bg-panel)",
      }}
    >
      <header style={{ flex: "none", padding: "12px 14px", borderBottom: "var(--hairline) solid var(--border)" }}>
        <button
          type="button"
          className="agent-teams-timeline-button"
          ref={backRef}
          onClick={onBack}
          style={{ marginBottom: 10 }}
        >
          ← {t(backToTask ? "teams.inspector.backToTask" : "teams.inspector.back")}
        </button>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span className={`agent-teams-dot agent-teams-dot--${member.status}`} aria-hidden="true" />
          <span style={{ fontWeight: "var(--fw-semibold)" }}>{member.name}</span>
          {isLead && <span className="agent-teams-member-role">{t("teams.leader")}</span>}
          {member.worktreePath && (
            <span className="agent-teams-badge agent-teams-badge--worktree" title={member.worktreePath}>
              {t("teams.inspector.worktree")}
            </span>
          )}
          {member.circuitBroken && (
            <span className="agent-teams-badge agent-teams-badge--danger">
              {t("teams.inspector.circuitBroken", { count: member.consecutiveFailures ?? 0 })}
            </span>
          )}
        </div>
        <dl
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "8px 16px",
            margin: "12px 0 0",
            fontSize: "var(--fs-small)",
          }}
        >
          <div>
            <dt className="agent-teams-member-role">{t("teams.inspector.role")}</dt>
            <dd style={{ margin: 0 }}>{roleLabel}</dd>
          </div>
          <div>
            <dt className="agent-teams-member-role">{t("teams.inspector.status")}</dt>
            <dd data-testid="agent-teams-member-status" style={{ margin: 0 }}>{statusLabel}</dd>
          </div>
          <div>
            <dt className="agent-teams-member-role">{t("teams.inspector.model")}</dt>
            <dd data-testid="agent-teams-member-model" style={{ margin: 0, overflowWrap: "anywhere" }}>{modelLabel}</dd>
          </div>
          <div>
            <dt className="agent-teams-member-role">{t("teams.inspector.provider")}</dt>
            <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{member.providerName ?? "—"}</dd>
          </div>
          <div style={{ gridColumn: "1 / -1" }}>
            <dt className="agent-teams-member-role">{t("teams.inspector.session")}</dt>
            <dd style={{ margin: 0, fontFamily: "var(--font-mono)", overflowWrap: "anywhere" }}>
              {member.sessionId ?? t("teams.inspector.noSession")}
            </dd>
          </div>
        </dl>
        {(member.lastError || recoveryHint || canRevive || reviveFeedback) && (
          <div
            data-testid="agent-teams-member-recovery"
            data-member-work-state={workState}
            style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}
          >
            {member.lastError && (
              <p
                data-testid="agent-teams-member-last-error"
                style={{ margin: 0, color: "var(--danger)", fontSize: "var(--fs-small)", overflowWrap: "anywhere" }}
              >
                {t("teams.inspector.error")}: {member.lastError}
              </p>
            )}
            {recoveryHint && (
              <p
                data-testid="agent-teams-member-recovery-hint"
                style={{ margin: 0, color: "var(--text-muted)", fontSize: "var(--fs-small)", overflowWrap: "anywhere" }}
              >
                {recoveryHint}
              </p>
            )}
            {canRevive && (
              <div>
                <button
                  type="button"
                  className="agent-teams-timeline-button agent-teams-timeline-button--primary"
                  data-testid="agent-teams-member-revive"
                  aria-disabled={reviveScopeUnavailable || reviveActions.busy || Boolean(memberReceipt) || Boolean(removalReceipt) || directSending}
                  title={reviveScopeUnavailable ? t("teams.needsYou.reviveScopeUnavailable") : undefined}
                  onClick={event => void handleRevive(event.currentTarget)}
                >
                  {member.circuitBroken ? t("teams.inspector.resetCircuit") : t("teams.inspector.revive")}
                </button>
              </div>
            )}
            {isLive && reviveScopeUnavailable && (
              <p role="status" style={{ margin: 0, fontSize: "var(--fs-small)", color: "var(--text-muted)", overflowWrap: "anywhere" }}>
                {t("teams.needsYou.reviveScopeUnavailable")}
              </p>
            )}
            {isLive && reviveFeedback && (
              <p role={memberReceipt === "uncertain" ? "alert" : "status"} style={{ margin: 0, fontSize: "var(--fs-small)", color: memberReceipt === "uncertain" ? "var(--warning)" : "var(--text-muted)", overflowWrap: "anywhere" }}>
                {reviveFeedback}
              </p>
            )}
            {isLive && (reviveScopeUnavailable || (memberReceipt && memberReceipt !== "pending")) && onActionDone && (
              <button type="button" className="agent-teams-timeline-button" onClick={event => {
                if (document.activeElement === event.currentTarget) backRef.current?.focus({ preventScroll: true });
                onActionDone();
              }}>{t("teams.needsYou.checkStatus")}</button>
            )}
          </div>
        )}
      </header>

      <div ref={reveal.scrollRootRef} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 14px" }}>
        {canControlLive && !member.isLead && (
          <section className="agent-teams-member-remove" aria-label={t("teams.inspector.removeMember")}>
            <button type="button" ref={removeOpener}
              className="agent-teams-timeline-button agent-teams-remove-button"
              data-testid="agent-teams-member-remove"
              aria-expanded={confirmRemove} aria-disabled={!removalKey || directSending || confirmRemove}
              onClick={() => {
                if (!removalKey || mutationPending.current || directSending || confirmRemove) return;
                setRemoveConfirmation(removalKey);
              }}>{t("teams.inspector.removeMember")}</button>
            {confirmRemove && (
              <div className="agent-teams-remove-confirm" data-testid="agent-teams-remove-confirm">
                <p>{t("teams.inspector.removeConfirm", { name: member.name })}</p>
                <div className="agent-teams-remove-actions">
                  <button type="button" ref={removeCancel} className="agent-teams-timeline-button"
                    onClick={() => { setRemoveConfirmation(null); removeOpener.current?.focus({ preventScroll: true }); }}>
                    {t("i18n.cancel")}
                  </button>
                  <button type="button" className="agent-teams-timeline-button agent-teams-remove-button"
                    data-testid="agent-teams-confirm-remove" onClick={event => void handleRemove(event.currentTarget)}>
                    {t("teams.inspector.removeConfirmAction")}
                  </button>
                </div>
              </div>
            )}
            {!removalKey && !removalReceipt && <p>{t("teams.inspector.removeUnavailable")}</p>}
            {removalReceipt && <p role={removalReceipt === "uncertain" ? "alert" : "status"}>
              {t(`teams.inspector.removeReceipt.${removalReceipt}`, { name: member.name })}
            </p>}
            {removalReceipt && removalReceipt !== "pending" && onActionDone && (
              <button type="button" className="agent-teams-timeline-button" onClick={event => {
                if (document.activeElement === event.currentTarget) backRef.current?.focus({ preventScroll: true });
                onActionDone();
              }}>
                {t("teams.needsYou.checkStatus")}
              </button>
            )}
          </section>
        )}
        <section className="agent-teams-section" aria-label={t("teams.inspector.taskHistory")}>
          <h3 className="agent-teams-section-title">
            {t("teams.inspector.taskHistory")} · {t("teams.status.completed").toLowerCase()} {completedCount}/{ticketHistory.length}
          </h3>
          {ticketHistory.length > 0 ? (
            <div data-testid="agent-teams-member-task-history">
              {TASK_GROUPS.map(({ group, labelKey }) => {
                const entries = ticketHistory.filter((entry) => ticketGroup(entry.urgency) === group);
                if (entries.length === 0) return null;
                return (
                  <div key={group} data-testid={`agent-teams-member-task-group-${group}`} style={{ marginTop: 8 }}>
                    <h4
                      className="agent-teams-member-role"
                      style={{ margin: "0 0 4px", fontSize: "var(--fs-micro)", color: "var(--text-dim)" }}
                    >
                      {t(labelKey)} · {entries.length}
                    </h4>
                    <ol style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
                      {entries.map(({ ticket, urgency }) => {
                        // 跨帧耗时：仅有历史时出现；无法计算（未结束）时不渲染。
                        const durationText = formatDurationHuman(historyByTicket.get(ticket.id)?.durationMs ?? null);
                        return (
                          <li
                            key={ticket.id}
                            data-testid={`agent-teams-member-task-${ticket.id}`}
                            data-task-state={urgency}
                            style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "var(--fs-small)" }}
                          >
                            <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", flex: "none" }}>#{ticket.id}</span>
                            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={ticket.subject}>
                              {ticket.subject}
                            </span>
                            {durationText ? (
                              <span
                                className="agent-teams-member-task-duration"
                                data-testid={`agent-teams-member-task-${ticket.id}-duration`}
                                style={{ color: "var(--text-dim)", flex: "none", fontVariantNumeric: "tabular-nums", fontSize: "var(--fs-micro)" }}
                              >
                                {t("teams.inspector.duration", { duration: durationText })}
                              </span>
                            ) : null}
                            <span className={`agent-teams-board-task-dot`} aria-hidden="true" />
                            <span style={{ color: "var(--text-muted)", flex: "none" }}>{t(ticketStateLabelKey(urgency))}</span>
                          </li>
                        );
                      })}
                    </ol>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="scheduled-hint">{t("teams.inspector.noTasks")}</p>
          )}
        </section>

        <section className="agent-teams-section" style={{ marginTop: 16 }} aria-label={t("teams.inspector.messages")}>
          <h3 className="agent-teams-section-title">{t("teams.inspector.messages")}</h3>
          {messages.length > 0 ? (
            <>
              <ol
                data-testid="agent-teams-member-messages"
                data-find-transcript=""
                style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 8 }}
              >
                {mountedMessages.map((row) => {
                const sent = row.sent;
                return (
                  <li
                    key={row.message.id}
                    data-testid={`agent-teams-member-message-${row.message.id}`}
                    data-find-row={row.message.id}
                    data-message-direction={sent ? "sent" : "received"}
                    data-message-body={row.body.kind}
                    style={{
                      // 发出=信息流（--info），收到=被唤醒（--accent），与 cc-haha 方向色一致。
                      borderLeft: `2px solid ${sent ? "var(--info)" : "var(--accent)"}`,
                      paddingLeft: 8,
                      fontSize: "var(--fs-small)",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--text-dim)", fontSize: "var(--fs-micro)" }}>
                      <span style={{ fontWeight: "var(--fw-semibold)" }}>
                        {t(sent ? "teams.inspector.sent" : "teams.inspector.received")}
                      </span>
                      <DirectionArrow sent={sent} />
                      <span style={{ fontFamily: "var(--font-mono)" }}>{row.peer === "*" ? t("teams.inspector.everyone") : row.peer}</span>
                      <time
                        dateTime={row.message.timestamp}
                        style={{ marginLeft: "auto", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}
                      >
                        {formatMessageTime(row.message.timestamp, locale)}
                      </time>
                    </div>
                    {row.body.kind === "text" ? (
                      <div style={{ marginTop: 2, fontSize: "var(--fs-small)", overflowWrap: "anywhere" }}>
                        <MarkdownBody>{row.body.text}</MarkdownBody>
                      </div>
                    ) : (
                      <p style={{ margin: "2px 0 0", color: "var(--text-muted)", overflowWrap: "anywhere" }}>
                        {rowDisplayText(row.message, row.body, "system", t)}
                      </p>
                    )}
                  </li>
                );
                })}
              </ol>
              {reveal.hasMore && (
                <div style={{ display: "flex", justifyContent: "center", marginTop: 8 }}>
                  <button
                    type="button"
                    className="agent-teams-show-earlier"
                    data-testid="agent-teams-member-show-earlier"
                    onClick={reveal.showMore}
                    style={{
                      border: "var(--hairline) solid var(--border)",
                      background: "var(--bg)",
                      color: "var(--text-muted)",
                      borderRadius: 999,
                      padding: "2px 10px",
                      fontSize: "var(--fs-micro)",
                      cursor: "pointer",
                      font: "inherit",
                    }}
                  >
                    {t("teams.inspector.showEarlier", { count: messages.length - mountedMessages.length })}
                  </button>
                </div>
              )}
            </>
          ) : (
            <p className="scheduled-hint">{t("teams.inspector.noMessages")}</p>
          )}
        </section>
      </div>

      {canControlLive && (
        <section
          className="agent-teams-direct-composer"
          data-testid="agent-teams-member-composer"
          aria-label={t("teams.inspector.direct.heading")}
        >
          <div className="agent-teams-direct-composer-head">
            <span className="agent-teams-section-title" style={{ margin: 0 }}>
              {t("teams.inspector.direct.heading")}
            </span>
            <div className="agent-teams-direct-mode">
              <AppSelect
                aria-label={t("teams.inspector.direct.modeLabel")}
                value={directMode}
                onValueChange={(value) => {
                  if (value === "followup" || value === "steer" || value === "interrupt") {
                    setDirectMode(value);
                  }
                }}
                options={[
                  { value: "followup", label: t("teams.inspector.direct.mode.followup") },
                  { value: "steer", label: t("teams.inspector.direct.mode.steer") },
                  { value: "interrupt", label: t("teams.inspector.direct.mode.interrupt") },
                ]}
              />
            </div>
          </div>
          <textarea
            className="agent-teams-direct-input"
            rows={2}
            value={directText}
            placeholder={t("teams.inspector.direct.placeholder")}
            disabled={directSending||directHeld||!directScope||!reviveActions.available}
            onChange={(event) => setDirectText(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                void handleSendDirect();
              }
            }}
          />
          <div className="agent-teams-direct-actions">
            {(!directScope||!reviveActions.available)&&<span role="status" className="agent-teams-direct-err">{t("teams.inspector.direct.scopeUnavailable")}</span>}
            {directFeedback&&directFeedback.receipt!=="unknown"&&(
              <span role="status" data-direct-receipt={directFeedback.receipt}
                className={directFeedback.receipt==="rejected"?"agent-teams-direct-err":"agent-teams-direct-ok"}>
                {directFeedback.recordedAt!==undefined&&<>{t("teams.inspector.direct.recordedReceipt",{time:new Date(directFeedback.recordedAt).toLocaleString(locale)})} </>}
                {t(`teams.inspector.direct.receipt.${directFeedback.receipt}`)}
                {directFeedback.actualMode==="followup"&&directFeedback.mode!=="followup"&&<> {t("teams.inspector.direct.followupInstead")}</>}
                {directFeedback.actualMode==="interrupt"&&<> {t("teams.inspector.direct.interruptAcknowledged")}</>}
              </span>
            )}
            {heldState==="pending"&&!directSending&&<span role="status">{t("teams.inspector.direct.sending")}</span>}
            {heldState==="unknown"&&!directSending&&<div className="agent-teams-direct-err" role="alert" data-direct-receipt="unknown">
              <p>{t("teams.inspector.direct.unknownHeld")}</p>
              {directHeldOperation(directKey)&&<button type="button" className="agent-teams-timeline-button"
                data-testid="agent-teams-direct-receipt-check" disabled={receiptChecking||!directScope||!reviveActions.available}
                onClick={()=>void checkDirectReceipt()}>{receiptChecking?t("teams.inspector.direct.checkingReceipt"):t("teams.inspector.direct.checkReceipt")}</button>}
              {receiptHint&&<p role="status" data-direct-readback={receiptHint}>{t(`teams.inspector.direct.readback.${receiptHint}`)}</p>}
              <button type="button" className="agent-teams-timeline-button" disabled={receiptChecking} onClick={()=>{
                if(!directKey||directSending||receiptController.current||!canControlLive||directHeldState(directKey)!=="unknown")return;
                setDirectText("");setDirectFeedback(null);setReceiptHint(null);setDirectHeld(directKey,null);
              }}>{t("teams.inspector.direct.reviewDiscard")}</button>
            </div>}
            <button
              type="button"
              className="agent-teams-timeline-button agent-teams-timeline-button--primary"
              data-testid="agent-teams-member-send"
              disabled={directSending || directHeld || !directScope || !reviveActions.available || reviveActions.busy || Boolean(removalReceipt) || confirmRemove || !directText.trim()}
              onClick={() => void handleSendDirect()}
            >
              {directSending ? t("teams.inspector.direct.sending") : t("teams.inspector.direct.send")}
            </button>
          </div>
        </section>
      )}

      <footer style={{ flex: "none", padding: "12px 14px", borderTop: "var(--hairline) solid var(--border)" }}>
        <button
          type="button"
          className="agent-teams-timeline-button agent-teams-timeline-button--primary"
          data-testid="agent-teams-member-open-session"
          disabled={!member.sessionId || !onOpenSession}
          onClick={() => member.sessionId && onOpenSession?.(member.sessionId)}
          style={{ width: "100%", padding: "8px 12px" }}
        >
          {t("teams.inspector.openSession", { name: member.name })}
        </button>
      </footer>
    </aside>
  );
}

/** 方向箭头（本仓无 lucide，内联 SVG）：发出→，收到←。 */
function DirectionArrow({ sent }: { sent: boolean }) {
  return (
    <svg
      width={11}
      height={11}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none" }}
    >
      {sent ? (
        <>
          <path d="M5 12h14" />
          <path d="m12 5 7 7-7 7" />
        </>
      ) : (
        <>
          <path d="M19 12H5" />
          <path d="m12 19-7-7 7-7" />
        </>
      )}
    </svg>
  );
}
