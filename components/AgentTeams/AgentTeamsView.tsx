"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTeamTimeline } from "@/hooks/useTeamTimeline";
import { useTeamReviveActions } from "@/hooks/useTeamReviveActions";
import {
  layoutSwimlanes,
  EVENT_HEIGHT,
  EVENT_WIDTH,
  LANE_LABEL_WIDTH,
  type MemberStatus,
  type SwimlaneEventType,
} from "@/lib/agent-teams-swimlane";
import { AppSelect } from "@/components/AppSelect";
import { TaskBoardCanvas, countTaskStates } from "@/components/AgentTeams/TaskBoardCanvas";
import { TeamTaskLocator } from "./TeamTaskLocator";
import { FormationBand } from "@/components/AgentTeams/FormationBand";
import { TeamMemberModelPanel } from "@/components/AgentTeams/TeamMemberModelPanel";
import { DispatchPanel } from "@/components/AgentTeams/DispatchPanel";
import { TeamLifecycleActions } from "@/components/AgentTeams/TeamLifecycleActions";
import { AgentTeamsRuntimeControls } from "@/components/AgentTeams/AgentTeamsRuntimeControls";
import { FallbackSettings } from "@/components/AgentTeams/FallbackSettings";
import { QuotaSettings } from "@/components/AgentTeams/QuotaSettings";
import { TeamApprovalModeSettings } from "@/components/AgentTeams/TeamApprovalModeSettings";
import { teamRuntimeScope } from "@/hooks/useTeamRuntimeControlStore";
import { TeamPlanApprovalEvidence } from "./TeamPlanApprovalEvidence";
import { TeamMailboxEvidence } from "./TeamMailboxEvidence";
import { TeamExecutionEvidence } from "@/components/AgentTeams/TeamExecutionEvidence";
import { matchesTeamOpeningIdentity, type TeamOpeningIdentity } from "./TeamConversationContext";
import { AgentTeamsNeedsYou } from "@/components/AgentTeams/AgentTeamsNeedsYou";
import { AgentTeamsMemberInspector } from "@/components/AgentTeams/AgentTeamsMemberInspector";
import { AgentTeamTaskDetail } from "@/components/AgentTeams/AgentTeamTaskDetail";
import { AgentTeamsCommunicationFeed } from "@/components/AgentTeams/AgentTeamsCommunicationFeed";
import { AgentTeamsLiveClock } from "@/components/AgentTeams/AgentTeamsLiveClock";
import { AgentTeamsReplayBar } from "@/components/AgentTeams/AgentTeamsReplayBar";
import { TeamWorkspaceNavigation, TeamWorkspaceReturnButton, TeamWorkspaceSection, type TeamWorkspaceSectionId, type TeamWorkspaceReturnAction } from "./TeamWorkspaceLayout";
import { formationNaturalWidth } from "@/lib/agent-teams-formation-layout";
import { deriveMemberWorkloads, idleMemberIds } from "./member-workload";
import { formatTeamActivityDate, formatTeamBytes, hasDisplayableUsage, shouldNoticeIdleTeam } from "./team-usage-display";

// C9 的派生函数与类型搬到了秒级时钟叶子组件（AgentTeamsLiveClock）——now 不再由本视图
// 持有。这里再导出一次，既有单测与外部引用（deriveLiveIndicator 的边界用例）不用改路径。
export { deriveLiveIndicator } from "@/components/AgentTeams/AgentTeamsLiveClock";
export type { LiveIndicator, LiveIndicatorInput } from "@/components/AgentTeams/AgentTeamsLiveClock";

/** 一条消息在编队总线上飞过的时间（与 cc-haha 的 MESSAGE_FLIGHT_MS 一致）。 */
const MESSAGE_FLIGHT_MS = 1500;
/** 飞线待发队列上限：一次积压再多也只排最近这些。 */
const FLIGHT_PENDING_LIMIT = 20;
/** seen id 集合的上限：超出后按当前快照窗口重建，避免长跑团队 Set 无限膨胀。 */
const FLIGHT_SEEN_LIMIT = 500;

interface Props {
  /** 指定团队名；缺省时自动挑选本机最新创建的团队。 */
  teamName?: string;
  /** 打开某成员会话（可选）。 */
  onOpenSession?: (sessionId: string) => void;
}

interface TeamSummary {
  /** 目录名（sanitize 后，稳定 id；用于选中与拉取 workbench）。 */
  name: string;
  /** 显示名：config.json 的 team.name，缺失回退目录名。 */
  displayName: string;
  description: string;
  memberCount: number;
  createdAt: string;
  // #63：GET /api/teams 平铺占用字段（v8 契约 @ 9b7c083）。全部可选+可空——
  // 缺失/null 一律不渲染对应片段，绝不编造占用。
  bytes?: number | null;
  files?: number;
  truncated?: boolean;
  lastActivityAt?: number | null;
  ended?: boolean | null;
  idleDays?: number | null;
  usageError?: string;
}

/** 成员状态 / 事件类型 → 中文标签键（动态键，usage 门禁自动跳过静态校验）。 */
function statusLabelKey(status: MemberStatus): string {
  return `teams.status.${status}`;
}
function eventLabelKey(type: SwimlaneEventType): string {
  return `teams.event.${type}`;
}
/** 成员角色（agentType）→ 本地化词条键（动态键，usage 门禁自动跳过静态校验）。 */
function roleLabelKey(role: string): string {
  return `teams.role.${role}`;
}

/** 工作台（整页视图）：左侧泳道/任务板/成员区，右侧成员检查器/通信流/收起导轨。 */
interface Props {
  /** 指定团队名（硬钉）；缺省时自动挑选本机最新创建的团队。 */
  teamName?: string;
  /**
   * 初始选中的团队名（来源会话所属的部门）。仅在名册里确实存在时才采用，
   * 且优先于「名册里最新创建的团队」——否则从会话 A 的部门点进来会显示 B 的团队。
   */
  initialTeamName?: string | null;
  /** An exact current creation card opening, not a name-only deep link. */
  expectedOpeningIdentity?: TeamOpeningIdentity;
  /** Explicit current attention summary opening from the conversation strip. */
  focusAttentionOnOpen?: boolean;
  /** 来源会话 id（返回链标识，透传到根节点 data 属性）。 */
  sourceSessionId?: string | null;
  /** 请求关闭本视图（返回链，由上层提供）。 */
  onRequestClose?: () => void;
  /** 打开某成员会话（可选）。 */
  onOpenSession?: (sessionId: string) => void;
  /**
   * 来源会话的 cwd（`/api/models?cwd=` 用）。缺它时路由退回**进程** cwd，而打包版的
   * 进程 cwd 是 `resources/server`，永远不在文件白名单里 → 400 → 模型目录为空，
   * 「换模型」下拉里一个模型都没有。
   */
  sessionCwd?: string | null;
  /**
   * 旧版调用签名保留，暂停由服务端按团队身份执行。
   * 上层不提供时暂停按钮不渲染（runtime 控件保持只读语义）。
   */
  onAbortLead?: () => void;
  /** 打开成员编辑入口（透传给 AgentTeamsRuntimeControls.onEditMembers；可选）。 */
  onEditMembers?: () => void;
}

/**
 * 泳道图页面（pi-web 专属）：每成员一条泳道（y=成员，x=时间）展示事件节点；
 * 消息流向不在这里画曲线，而是由上方编队带的总线逐条飞过（同 cc-haha）。
 * 数据来自 GET /api/teams/[team]/workbench。
 */
export function AgentTeamsView({
  teamName,
  initialTeamName,
  expectedOpeningIdentity,
  focusAttentionOnOpen,
  sourceSessionId,
  onRequestClose,
  onOpenSession,
  sessionCwd,
  onEditMembers,
}: Props) {
  const { t, locale } = useI18n();
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  // 初始选中：硬钉 teamName 优先；否则来源会话的 initialTeamName（乐观），名册加载后再校正。
  const [selected, setSelected] = useState<string | null>(teamName ?? initialTeamName ?? null);
  const [openingIdentity,setOpeningIdentity]=useState(expectedOpeningIdentity??null);
  const attentionFocusPending=useRef(!!focusAttentionOnOpen);
  const [listFailed, setListFailed] = useState(false);
  const [listLoading, setListLoading] = useState(!teamName);
  // 生命周期操作（停止/回收）成功后重拉团队名册的触发键（见 handleLifecycleDone）。
  const [teamsReloadKey, setTeamsReloadKey] = useState(0);
  const [modelPanel, setModelPanel] = useState<{ scope: string | null; mode: "single" | "batch"; memberIds: string[] } | null>(null);
  // C7 成员检查器 / C8 任务详情抽屉 / C11 通信列表面板的选择态。
  const [storedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [storedTicketId, setSelectedTicketId] = useState<string | null>(null);
  const [taskMemberDrill, setTaskMemberDrill] = useState<{ scope: string | null; ticketId: string; memberId: string } | null>(null);
  const [taskOpener, setTaskOpener] = useState<{ scope: string | null; element: HTMLElement } | null>(null);
  // 通信流悬停行的「画布聚焦」通道：只点亮对应任务，不打开任务抽屉（与点击不同）。
  const [focusedTicketId, setFocusedTicketId] = useState<string | null>(null);
  const [storedCommOpen, setCommOpen] = useState(false);
  // 失败告警旁「重试」的触发键：同时重拉团队名册与时间线轮询（见 handleRetryLists）。
  const [retryKey, setRetryKey] = useState(0);
  // 会话时钟不再由本视图持有：每秒 now 下沉到 AgentTeamsLiveClock 叶子组件，
  // 避免整页（画布/泳道/通信流）每秒重渲染一次。
  const timeline = useTeamTimeline(selected, retryKey);
  const rootRef = useRef<HTMLElement>(null);
  const rightDockRef = useRef<HTMLDivElement>(null);
  const commPanelRef = useRef<HTMLElement>(null);
  const commRailRef = useRef<HTMLButtonElement>(null);
  const commRailFocusIntent = useRef(false);
  const communicationReturnRef = useRef<{ scope: string | null; opener: HTMLButtonElement } | null>(null);
  // 飞线队列：head 带 deadline，追加新消息只进 pending，不重置当前这条的计时器。
  const [flightHead, setFlightHead] = useState<{ id: string; expiresAt: number } | null>(null);
  const [flightPending, setFlightPending] = useState<string[]>([]);
  const flightSeenRef = useRef<{ teamId: string; ids: Set<string> } | null>(null);
  // 窄屏（≤640px）右栏改为覆盖式抽屉；具体几何由样式层（lead）负责。
  const isMobile = useIsMobile();
  useLayoutEffect(() => {
    if (!isMobile || !commRailFocusIntent.current) return;
    commRailFocusIntent.current = false;
    if (document.activeElement !== document.body) return;
    rootRef.current?.querySelector<HTMLButtonElement>('[data-testid="agent-teams-workspace-communication"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [isMobile]);

  // 角色名走 i18n；没有对应词条时回退到 role 原文，绝不把 key 名渲染到界面。
  const roleLabel = useCallback((role: string): string => {
    const key = roleLabelKey(role);
    const label = t(key);
    return label === key ? role : label;
  }, [t]);

  // 当前展示的快照：实时跟随时是末条，回放时是 historyIndex 指向的那一格。
  const observedSnapshot=timeline.currentSnapshot;
  const openingMismatch=!!openingIdentity&&!!observedSnapshot&&!matchesTeamOpeningIdentity(observedSnapshot,openingIdentity);
  // Never show (or act on) a same-name replacement from a recorded creation
  // card. Explicit team selection can start a separate current workbench.
  const snapshot = openingMismatch?null:observedSnapshot;
  const hasWorkspaceSnapshot = Boolean(snapshot);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const backFocusIntent = useRef(false);
  const returnAction: TeamWorkspaceReturnAction | undefined = onRequestClose ? {
    onReturn: onRequestClose,
    buttonRef: backButtonRef,
    onFocus: () => { backFocusIntent.current = true; },
    onBlur: relatedTarget => { if (relatedTarget) backFocusIntent.current = false; },
  } : undefined;
  useLayoutEffect(() => {
    // A loading/error header can exchange places with the sticky nav when
    // exact data arrives (or is revoked). Preserve only genuine Back focus.
    if (backFocusIntent.current && document.activeElement === document.body) {
      backButtonRef.current?.focus({ preventScroll: true });
    }
  }, [hasWorkspaceSnapshot]);

  // 上一帧（同一时间线口径）：任务画布据此判定「上一帧 blocked、本帧 available」的刚解锁高亮。
  const previousSnapshot = timeline.selectedIndex > 0
    ? timeline.snapshots[timeline.selectedIndex - 1]
    : undefined;
  // #55（忙闲可见，纯读派生）：空闲成员名（按名册顺序）与未认领派活数。
  const idleNames = useMemo(() => {
    if (!snapshot) return [] as string[];
    const ids = idleMemberIds(snapshot);
    return ids.map((id) => snapshot.members.find((member) => member.id === id)?.name ?? id);
  }, [snapshot]);
  const orphanCount = useMemo(() => {
    if (!snapshot) return 0;
    const { orphan } = deriveMemberWorkloads(snapshot);
    return orphan.runningCount + orphan.pendingCount;
  }, [snapshot]);
  // #58：ticketId → subject（调度建议行的票标题展示；纯映射，缺票回退 ticketId）。
  const ticketSubjects = useMemo(() => {
    const map: Record<string, string> = {};
    for (const ticket of snapshot?.tickets ?? []) map[ticket.id] = ticket.subject;
    return map;
  }, [snapshot]);
  const loading = listLoading
    || timeline.loading
    || (selected !== null && timeline.latestIndex < 0 && !timeline.failed);
  const failed = listFailed || timeline.failed;
  // A pinned newest frame is still replay. Never address a live team from
  // replay, an obsolete selection, or a snapshot whose refresh has failed.
  const canControlTeam = Boolean(selected && snapshot?.team.id === selected
    && !timeline.isReplaying && timeline.isLive && !failed && !loading);

  // Receipts from a prior team/replay cannot reset the active timeline.
  const teamIdentity = snapshot ? JSON.stringify([selected, snapshot.team.id, snapshot.team.incarnationId]) : null;
  const [selectionIdentity, setSelectionIdentity] = useState<string | null>(null);
  const currentTeamIdentityRef = useRef(teamIdentity);
  currentTeamIdentityRef.current = teamIdentity;
  // Do not render stale inspector IDs for even one frame when an incarnation
  // replaces the currently selected team's directory with the same IDs.
  const selectionCurrent = selectionIdentity === teamIdentity;
  // The legacy slug fallback is not a trustworthy incarnation.
  const memberModelIdentity = snapshot && snapshot.team.incarnationId && snapshot.team.incarnationId !== snapshot.team.id
    && snapshot.team.leadSessionId && snapshot.team.leadSessionId !== "unknown-session"
    ? { incarnationId: snapshot.team.incarnationId, leadSessionId: snapshot.team.leadSessionId } : null;
  const modelIdentityKey = memberModelIdentity ? JSON.stringify([teamIdentity, memberModelIdentity.leadSessionId]) : null;
  const [memberStartMount,setMemberStartMount] = useState<HTMLDivElement|null>(null);
  const canChangeMemberModels = canControlTeam && selectionCurrent && memberModelIdentity !== null;
  const reviveActions = useTeamReviveActions(snapshot, selected, canControlTeam && selectionCurrent, memberModelIdentity);
  const selectedMemberId = selectionCurrent ? storedMemberId : null;
  const selectedTicketId = selectionCurrent ? storedTicketId : null;
  const commOpen = selectionCurrent && storedCommOpen;
  const refreshScope = useRef<string | null>(null);
  useEffect(() => {
    refreshScope.current = canControlTeam ? teamIdentity : null;
    return () => { refreshScope.current = null; };
  }, [canControlTeam, teamIdentity]);
  const refreshAfterAction = () => {
    if (teamIdentity && refreshScope.current === teamIdentity) setRetryKey((key) => key + 1);
  };

  useEffect(() => { rootRef.current?.focus({ preventScroll: true }); }, []);
  useEffect(()=>{
    if(!attentionFocusPending.current||!snapshot||!canControlTeam||!selectionCurrent)return;
    attentionFocusPending.current=false;
    const root=rootRef.current;
    // A completed loading transition must not steal focus from any human
    // already interacting with the workbench. Focus a read-only region once,
    // never a recovery/revive button and never a historical or foreign frame.
    if(!root||(document.activeElement!==root&&document.activeElement!==document.body))return;
    const attention=root.querySelector<HTMLElement>('[data-testid="agent-teams-needs-you"]');
    if(!attention)return;
    attention.scrollIntoView({block:"start",behavior:"instant"});
    attention.focus({preventScroll:true});
  },[snapshot,canControlTeam,selectionCurrent]);

  // 解析团队：硬钉 teamName > 名册里仍有效的当前选中 > initialTeamName（来源会话的
  // 部门）> 名册里最新创建的团队。修掉「从会话 A 的部门点进来却显示 B 的团队」。
  // 注意：即便硬钉了 teamName 也照常拉名册——团队下拉与占用行需要名册，否则从会话
  // 头部团队条进来时 picker/占用行会消失。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/teams", { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as { teams: TeamSummary[] };
        if (cancelled) return;
        setTeams(data.teams);
        // 名册成功即清掉失败横幅：网络抖动恢复后不该一直挂着上一条错误。
        setListFailed(false);
        const inRoster = (name: string | null | undefined): name is string =>
          Boolean(name && data.teams.some((team) => team.name === name));
        const latest = [...data.teams].sort((a, b) => (b.createdAt < a.createdAt ? -1 : 1))[0]?.name ?? null;
        setSelected((current) => {
          if (teamName) return teamName;
          if (inRoster(current)) return current;
          if (inRoster(initialTeamName)) return initialTeamName;
          return latest;
        });
      } catch {
        if (!cancelled) { setListFailed(true); setListLoading(false); }
      } finally {
        if (!cancelled) setListLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [teamName, initialTeamName, teamsReloadKey, retryKey]);

  // 失败告警旁的「重试」：清掉失败态并同时重拉名册与时间线（同一触发键）。
  const handleRetryLists = useCallback(() => {
    setListFailed(false);
    setListLoading(true);
    setRetryKey((key) => key + 1);
  }, []);

  // d5-3：生命周期操作成功后的收尾（TeamLifecycleActions.onDone）。回收删除了团队
  // 目录——重拉名册，且若删的正是当前选中团队则放开选中，让它回落到名册里其余
  // 团队（teams effect 的 `current ?? 最新` 会接管）；停止不删目录，只重拉名册。
  const lifecycleScope = useRef<string | null>(null);
  lifecycleScope.current = canControlTeam && selectionCurrent && memberModelIdentity && selected
    ? JSON.stringify([selected, memberModelIdentity.incarnationId, memberModelIdentity.leadSessionId]) : null;
  const handleLifecycleDone = useCallback((doneTeam: string, action: string, identity?: {incarnationId: string; leadSessionId: string}) => {
    if (!identity || lifecycleScope.current !== JSON.stringify([doneTeam, identity.incarnationId, identity.leadSessionId])) return;
    setTeamsReloadKey((key) => key + 1);
    if (action === "reclaim") {
      setSelected((current) => (current === doneTeam ? null : current));
    }
  }, []);

  // d5-2：切换团队时关闭成员换模型面板——面板若带着上一团队选中的 memberIds
  // 存活，提交会把那批成员打到新团队的 PATCH 上（批量→单个切换同理，由
  // 渲染处的 key 兜底，这里只管跨团队残留）。
  useEffect(() => {
    setModelPanel(null);
  }, [selected, canControlTeam, modelIdentityKey]);

  // 切换团队时清掉成员检查器/任务抽屉/画布聚焦的选择，避免带着上一团队的 id 指向新团队。
  useEffect(() => {
    setSelectedMemberId(null);
    setSelectedTicketId(null);
    setTaskMemberDrill(null);
    setTaskOpener(null);
    setFocusedTicketId(null);
    setCommOpen(false);
    communicationReturnRef.current = null;
    setSelectionIdentity(teamIdentity);
  }, [teamIdentity]);

  // C9 会话时钟：仅在实时跟随时每秒跳动（回放时冻结，改为显示帧时间）。
  // 定时器在 AgentTeamsLiveClock 内部，本视图不再因为秒针而重渲染。

  const layout = useMemo(() => (snapshot ? layoutSwimlanes(snapshot) : null), [snapshot]);

  // 跨泳道流向走编队总线的「飞行」，不再在时间轴上画曲线（同 cc-haha）：
  // 只把这一帧新出现的消息排进 pending，一条飞 1.5s。首次加载/切换团队只记基线不飞。
  //
  // 计时器由 head 的 deadline 驱动：追加新消息只动 pending，不会重建当前这条的
  // setTimeout——否则团队频繁发言时每 3 秒到一条新消息就把正在飞的那条无限续命。
  useEffect(() => {
    if (!snapshot) return;
    const teamId = snapshot.team?.id ?? "";
    const messages = snapshot.messages ?? [];
    const seen = flightSeenRef.current;
    if (!seen || seen.teamId !== teamId) {
      flightSeenRef.current = { teamId, ids: new Set(messages.map((message) => message.id)) };
      setFlightHead(null);
      setFlightPending([]);
      return;
    }
    const fresh = messages.filter((message) => !seen.ids.has(message.id));
    for (const message of messages) seen.ids.add(message.id);
    // seen 集合按当前快照窗口裁剪：长时间运行的团队消息只增不减，Set 会无限膨胀。
    // 超出上限就重建为当前窗口里的 id（旧消息已不在快照中，不会因此重新排队）。
    if (seen.ids.size > FLIGHT_SEEN_LIMIT) {
      seen.ids = new Set(messages.map((message) => message.id));
    }
    if (!timeline.isLive || fresh.length === 0) return;
    setFlightPending((queue) => [...queue, ...fresh.map((message) => message.id)].slice(-FLIGHT_PENDING_LIMIT));
  }, [snapshot, timeline.isLive]);

  // 进入回放 / 退出实时跟随：清空飞线（历史帧不该产生新的飞行动画）。
  useEffect(() => {
    if (timeline.isLive) return;
    setFlightHead(null);
    setFlightPending([]);
  }, [timeline.isLive]);

  // 队首出队：只有 head 为空时才从 pending 取一条，起始时间记为「现在」。
  useEffect(() => {
    if (flightHead !== null || flightPending.length === 0) return;
    const [next, ...rest] = flightPending;
    setFlightPending(rest);
    setFlightHead({ id: next, expiresAt: Date.now() + MESSAGE_FLIGHT_MS });
  }, [flightHead, flightPending]);

  // 到点下线：依赖只有 head（pending 追加不会重置本定时器）。
  useEffect(() => {
    if (!flightHead) return;
    const remaining = Math.max(0, flightHead.expiresAt - Date.now());
    const timer = window.setTimeout(() => setFlightHead(null), remaining);
    return () => window.clearTimeout(timer);
  }, [flightHead]);

  // 当前飞行的消息 id（编队带总线 + 通信流活动行共用同一个入口）。
  const activeMessageId = flightHead?.id ?? null;

  // 五态紧急度计数：与任务画布同源（lib/agent-teams-task-layout.ts）。
  const counts = useMemo(() => countTaskStates(snapshot?.tickets ?? []), [snapshot]);
  // d4-1：完成度只认 countTaskStates 的 completed，不再自数 `status === "ended"`——
  // 那是绕开真源的第三种口径：失败票同样 ended，却会被算进「已完成」，与统计头、
  // 画布配色（taskToneClass）分叉。
  const progress = useMemo(() => {
    if (!snapshot) return { done: 0, total: 0, percent: 0 };
    const total = snapshot.tickets.length;
    const done = counts.completed;
    return { done, total, percent: total > 0 ? Math.round((done / total) * 100) : 0 };
  }, [snapshot, counts]);
  // 画布宽度：编队带需要按成员数撑开，任务泳道共用同一宽度才不会错位。
  const boardWidth = useMemo(
    () => (snapshot ? formationNaturalWidth(snapshot.members.length) : 0),
    [snapshot],
  );
  // 当前团队的展示名与成员数（生命周期确认文案要用 displayName，URL 用 name）。
  const currentTeam = useMemo(
    () => teams.find((team) => team.name === selected) ?? null,
    [teams, selected],
  );
  const currentDisplayName = currentTeam?.displayName ?? selected ?? "";
  const currentMemberCount = currentTeam?.memberCount ?? snapshot?.members.length ?? 0;

  // C7：当前选中的成员（名册首位为队长，队长也允许查看详情）。
  const selectedMember = useMemo(
    () => (snapshot && selectedMemberId ? snapshot.members.find((member) => member.id === selectedMemberId) ?? null : null),
    [snapshot, selectedMemberId],
  );
  const currentTaskDrill = taskMemberDrill && taskMemberDrill.scope === teamIdentity && taskMemberDrill.ticketId === selectedTicketId
    ? taskMemberDrill : null;
  const taskDetailSuspended = Boolean(currentTaskDrill && selectedMember?.id === currentTaskDrill.memberId);
  const selectedMemberIsLead = Boolean(
    selectedMember && snapshot && snapshot.members[0]?.id === selectedMember.id,
  );
  // 右列是否展开（检查器或通信流面板占用时）：任务抽屉据此避让。
  const dockOpen = Boolean(selectedMember) || commOpen;
  // C9：运行中的成员数（不含队长，队长恒 running）。
  const workingCount = useMemo(
    () => (snapshot ? snapshot.members.slice(1).filter((member) => member.status === "running").length : 0),
    [snapshot],
  );
  // C11：通信流收起导轨上的消息计数（messages = 邮箱消息投影，见 lib/agent-teams-swimlane）。
  const messageCount = snapshot?.messages.length ?? 0;

  // C7：点成员 → 打开检查器并展开右列。
  const openMemberInspector = useCallback((memberId: string, communicationOrigin?: { scope: string | null; opener: HTMLButtonElement }) => {
    communicationReturnRef.current = communicationOrigin ?? null;
    setTaskMemberDrill(null);
    setTaskOpener(null);
    setSelectedTicketId(null);
    setSelectedMemberId(memberId);
    setCommOpen(true);
  }, []);

  const inspectTaskOwner = (memberId: string) => {
    if (!selectionCurrent || !snapshot || snapshot.team.id !== selected || !selectedTicketId
      || snapshot.tickets.filter(ticket => ticket.id === selectedTicketId).length !== 1
      || snapshot.members.filter(member => member.id === memberId).length !== 1) return;
    communicationReturnRef.current = null;
    setTaskMemberDrill({ scope: teamIdentity, ticketId: selectedTicketId, memberId });
    // Keep the exact task, its original opener and the communication choice.
    // The detail's own scroll/focus is suspended until the inspector closes.
    setSelectedMemberId(memberId);
  };

  const evidenceOpener = useRef<{ scope: string | null; element: HTMLElement; rail: boolean } | null>(null);
  const navigateEvidence = (kind: "member" | "task", id: string, readOnlyInspection = false, opener?: HTMLButtonElement) => {
    if ((!readOnlyInspection && !canControlTeam) || !selectionCurrent || !snapshot || snapshot.team.id !== selected) return;
    const matches = kind === "member" ? snapshot.members.filter(member => member.id === id)
      : snapshot.tickets.filter(ticket => ticket.id === id);
    if (matches.length !== 1) return;
    const active = opener?.isConnected ? opener : document.activeElement;
    evidenceOpener.current = active instanceof HTMLElement ? { scope: teamIdentity, element: active, rail: false } : null;
    communicationReturnRef.current = null;
    setTaskMemberDrill(null);
    setTaskOpener(kind === "task" && active instanceof HTMLElement ? { scope: teamIdentity, element: active } : null);
    setCommOpen(false);
    setSelectedMemberId(kind === "member" ? id : null);
    setSelectedTicketId(kind === "task" ? id : null);
  };

  // Esc 的关闭优先级（T8）：成员检查器 → 通信面板 → 任务抽屉，一次只关最上层。
  // preventDefault 留在 main 的 onKeyDown（interaction.md P2）：本页根节点持焦时
  // Esc 不得落到 window 全局快捷键停掉仍在后台运行的 agent。
  const handleEscapeKey = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape") return;
    if (selectedMemberId) { setSelectedMemberId(null); return; }
    if (commOpen) { setCommOpen(false); return; }
    if (selectedTicketId) { setSelectedTicketId(null); setTaskMemberDrill(null); }
  }, [selectedMemberId, commOpen, selectedTicketId]);

  // 面板焦点管理（T8）：打开时焦点进入面板容器，全部关闭后归还给打开前的元素。
  // 检查器/通信列共享右栏容器（检查器优先），任务详情抽屉独立（组件自带 tabIndex=-1）。
  const topPanelKey = selectedMember
    ? `member:${selectedMember.id}`
    : currentTaskDrill
      ? "ticket"
      : commOpen
      ? "comm"
      : selectedTicketId
        ? "ticket"
        : null;
  // If a task overlays an already-open inspector for the same person,
  // hiding that task is still a new focus transition into the visible dock.
  const focusPanelKey = taskDetailSuspended ? `${topPanelKey}:task` : topPanelKey;
  const panelFocusRef = useRef<{ key: string | null; origin: HTMLElement | null; scope: string | null; rail: boolean }>({
    key: null, origin: null, scope: null, rail: false,
  });
  useEffect(() => {
    const previous = panelFocusRef.current.key;
    if (focusPanelKey === previous && panelFocusRef.current.scope === teamIdentity) return;
    const doc = typeof document === "undefined" ? null : document;
    if (topPanelKey === null) {
      const origin = panelFocusRef.current.origin;
      const { scope, rail } = panelFocusRef.current;
      const active = doc?.activeElement;
      panelFocusRef.current = { key: null, origin: null, scope: teamIdentity, rail: false };
      // The rail is replaced while its drawer is open. Restore its new DOM
      // button only for this workspace identity, not a newly selected team.
      if (active && active !== doc?.body && active !== rightDockRef.current && active !== origin) return;
      if (scope === teamIdentity && origin?.isConnected) origin.focus({ preventScroll: true });
      else if (scope === teamIdentity && rail) {
        // A desktop rail opener may have become a narrow drawer while open.
        const returnTarget = commRailRef.current
          ?? rootRef.current?.querySelector<HTMLButtonElement>('[data-testid="agent-teams-workspace-communication"]:not(:disabled)');
        (returnTarget ?? rootRef.current)?.focus({ preventScroll: true });
      }
      else if (scope === teamIdentity && origin?.matches("[data-task-locator-result]")) {
        (rootRef.current?.querySelector<HTMLInputElement>("[data-team-task-locator-input]:not(:disabled)") ?? rootRef.current)?.focus({ preventScroll: true });
      } else if (doc?.activeElement === doc?.body) rootRef.current?.focus({ preventScroll: true });
      return;
    }
    if (previous === null || panelFocusRef.current.scope !== teamIdentity || evidenceOpener.current) {
      const captured = evidenceOpener.current?.scope === teamIdentity ? evidenceOpener.current : null;
      const active = captured?.element ?? doc?.activeElement;
      evidenceOpener.current = null;
      panelFocusRef.current = {
        key: focusPanelKey,
        origin: active instanceof HTMLElement ? active : null,
        scope: teamIdentity,
        rail: captured?.rail === true,
      };
    } else {
      panelFocusRef.current = { ...panelFocusRef.current, key: focusPanelKey };
    }
    // The task portal owns its own focus including a retained owner drill
    // return. Never schedule a competing dock focus for it.
    if (topPanelKey === "ticket") return;
    // 面板在本轮渲染里刚挂载，等一帧再聚焦。
    if (typeof window === "undefined") return;
    const activeBeforeFrame = doc?.activeElement;
    const communicationReturn = topPanelKey === "comm" && previous?.startsWith("member:")
      ? communicationReturnRef.current : null;
    if (topPanelKey === "comm") communicationReturnRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      const target = rightDockRef.current;
      const active = doc?.activeElement;
      // A fast keyboard/touch action may already have focused a control in
      // the new panel while this deferred frame was waiting. Do not steal it
      // (or another intentional focus change outside the panel).
      if (!target || (active instanceof HTMLElement && active !== target
        && target.contains(active) && active.getClientRects().length)) return;
      if (active && active !== doc?.body && active !== activeBeforeFrame && active !== panelFocusRef.current.origin) return;
      if (communicationReturn?.scope === teamIdentity && communicationReturn.opener.isConnected
        && commPanelRef.current?.contains(communicationReturn.opener)
        && communicationReturn.opener.getClientRects().length) {
        communicationReturn.opener.focus({ preventScroll: true });
      } else {
        target.focus({ preventScroll: true });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusPanelKey, topPanelKey, teamIdentity]);

  const workspaceSections: {id: TeamWorkspaceSectionId; label: string; count?: number}[] = [
    {id:"overview",label:t("teams.workspace.overview")},
    {id:"tasks",label:t("teams.ticketsHeading"),count:snapshot?.tickets.length},
    {id:"members",label:t("teams.membersHeading"),count:snapshot?.members.length},
    {id:"activity",label:t("teams.workspace.activity")},
    ...(!timeline.isReplaying?[{id:"settings" as const,label:t("teams.workspace.settings")}]:[]),
  ];
  const toggleCommunication = (opener: HTMLButtonElement) => {
    if (!selectionCurrent || selectedMember) return;
    if (commOpen) { setCommOpen(false); return; }
    evidenceOpener.current = { scope: teamIdentity, element: opener, rail: false };
    setCommOpen(true);
  };

  return (
    <main
      ref={rootRef}
      tabIndex={-1}
      className="scheduled-view agent-teams-view"
      aria-label={t("teams.title")}
      data-source-session-id={sourceSessionId ?? undefined}
      style={{ overflow: "hidden" }}
      // 根节点挂载时就会拿到焦点（:216）。Esc 在这里不能落到 window 的全局快捷键，
      // 否则会停掉仍在后台运行的 agent（与 ScheduledView / AutofixView 同一写法）。
      onKeyDown={(event) => { if (event.key === "Escape") event.preventDefault(); handleEscapeKey(event); }}
    >
      {/* 左右分栏：左=既有整页工作台（自身滚动），右=成员检查器/通信流/导轨（C7/C11）。 */}
      <div className="agent-teams-workbench-row">
      <div className="scheduled-shell agent-teams-shell">
        <header className="scheduled-header agent-teams-header">
          <div>
            {!snapshot && returnAction && <TeamWorkspaceReturnButton action={returnAction} fallback />}
            <h2 className="scheduled-title">{t("teams.overview.workspace")}</h2>
          </div>
          {teams.length > 1 && (
            <div className="agent-teams-picker">
              <AppSelect
                aria-label={t("teams.pickTeam")}
                value={selected ?? ""}
                onValueChange={name=>{attentionFocusPending.current=false;setOpeningIdentity(null);setSelected(name);}}
                options={teams.map((team) => ({ value: team.name, label: team.displayName }))}
              />
            </div>
          )}
        </header>

        {failed && (
          <p className="scheduled-error" role="alert">
            {t("teams.loadFailed")}
            <button
              type="button"
              className="agent-teams-timeline-button agent-teams-retry"
              onClick={handleRetryLists}
            >
              {t("teams.retry")}
            </button>
          </p>
        )}
        {loading && !snapshot && !failed && <p className="scheduled-hint">{t("teams.loading")}</p>}
        {openingMismatch&&<p role="alert" className="scheduled-error" data-testid="team-opening-scope-changed">{t("teams.inline.openScopeChanged")}</p>}
        {!loading && !failed && !snapshot&&!openingMismatch && <p className="scheduled-hint">{t("teams.empty")}</p>}

        {snapshot && (
          <>
            <TeamWorkspaceNavigation
              scope={teamIdentity}
              sections={workspaceSections}
              communicationOpen={commOpen}
              communicationDisabled={!selectionCurrent || Boolean(selectedMember)}
              messageCount={messageCount}
              onCommunication={toggleCommunication}
              returnAction={returnAction}
            />
            <TeamWorkspaceSection id="overview" label={t("teams.workspace.overview")}>
            <section className="agent-teams-overview" data-testid="agent-teams-overview" aria-label={t("teams.overview.heading")}>
              <div className="agent-teams-overview-title">
                <div>
                  <p className="agent-teams-overview-eyebrow">{t("teams.overview.heading")}</p>
                  <h3>{snapshot.team.name || snapshot.team.id}</h3>
                  {snapshot.team.description && (
                    <p className="agent-teams-overview-goal" data-testid="agent-teams-overview-goal">{snapshot.team.description}</p>
                  )}
                </div>
                <span className="agent-teams-overview-context" data-testid="agent-teams-overview-context">{timeline.isReplaying ? t("teams.overview.historical") : failed || !canControlTeam ? t("teams.overview.unverified") : t("teams.overview.current")}</span>
              </div>
              <div className="agent-teams-overview-metrics">
                <div className="agent-teams-overview-progress">
                  <div className="agent-teams-progress" role="progressbar" aria-label={t("teams.progress", { done: progress.done, total: progress.total })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}>
                    <div className="agent-teams-progress-fill" style={{ width: `${progress.percent}%` }} />
                  </div>
                  <p className="scheduled-hint">{t("teams.progress", { done: progress.done, total: progress.total })}</p>
                </div>
                <div className="agent-teams-board-header-meta">
                  <span className={`agent-teams-phase agent-teams-phase--${snapshot.team.status}`}>
                    {t(`teams.phase.${snapshot.team.status}`)}
                  </span>
                  <div className="agent-teams-board-stats" role="group" aria-label={t("teams.ticketsHeading")}>
                    <div className="agent-teams-board-stat">
                      <span className="agent-teams-board-stat-label">{t("teams.stats.completed")}</span>
                      <span className="agent-teams-board-stat-value">{counts.completed}/{snapshot.tickets.length}</span>
                    </div>
                    <div className="agent-teams-board-stat agent-teams-board-stat--info">
                      <span className="agent-teams-board-stat-label">{t("teams.stats.running")}</span>
                      <span className="agent-teams-board-stat-value">{counts.running}</span>
                    </div>
                    <div className="agent-teams-board-stat agent-teams-board-stat--info">
                      <span className="agent-teams-board-stat-label">{t("teams.stats.assigned")}</span>
                      <span className="agent-teams-board-stat-value">{counts.assigned}</span>
                    </div>
                    <div className="agent-teams-board-stat">
                      <span className="agent-teams-board-stat-label">{t("teams.stats.available")}</span>
                      <span className="agent-teams-board-stat-value">{counts.available}</span>
                    </div>
                    <div className="agent-teams-board-stat agent-teams-board-stat--muted">
                      <span className="agent-teams-board-stat-label">{t("teams.stats.blocked")}</span>
                      <span className="agent-teams-board-stat-value">{counts.blocked}</span>
                    </div>
                    <div className="agent-teams-board-stat agent-teams-board-stat--danger">
                      <span className="agent-teams-board-stat-label">{t("teams.urgency.failed")}</span>
                      <span className="agent-teams-board-stat-value">{counts.failed}</span>
                    </div>
                    {counts.cancelled>0&&<div className="agent-teams-board-stat agent-teams-board-stat--muted">
                      <span className="agent-teams-board-stat-label">{t("teams.stats.cancelled")}</span>
                      <span className="agent-teams-board-stat-value">{counts.cancelled}</span>
                    </div>}
                    {counts.settled>0&&<div className="agent-teams-board-stat agent-teams-board-stat--muted">
                      <span className="agent-teams-board-stat-label">{t("teams.stats.settled")}</span>
                      <span className="agent-teams-board-stat-value">{counts.settled}</span>
                    </div>}
                  </div>
                  {/* C9 Live 指示：仅在实时跟随时显示 following 徽标 + 三态提示 + 已用时长 + 会话时钟。
                      秒级 now 在 AgentTeamsLiveClock 内部推进，本视图只在 isLive 时挂载它；
                      叶子组件再自行判断页面可见性（隐藏时停表、切回前台补一次）。
                      live/replay 切换本身由下方时间轴负责，这里只补额外视觉信息。 */}
                  {canControlTeam && (
                    <AgentTeamsLiveClock
                      teamStatus={snapshot.team.status}
                      workingCount={workingCount}
                      createdAt={snapshot.team.createdAt}
                      generatedAt={snapshot.generatedAt}
                    />
                  )}
                </div>
              </div>
            </section>
            <TeamPlanApprovalEvidence
              key={JSON.stringify([teamIdentity,snapshot.team.leadSessionId,timeline.isReplaying,canControlTeam&&selectionCurrent])}
              snapshot={snapshot} mode={timeline.isReplaying?"historical":canControlTeam&&selectionCurrent?"current":"last-known"}
              sourceSessionId={sourceSessionId} onRequestClose={onRequestClose} onOpenSession={onOpenSession}
            />
            <AgentTeamsNeedsYou
              key={teamIdentity ?? ""}
              snapshot={snapshot}
              teamName={selected}
              isLive={canControlTeam}
              onSelectMember={(id, opener) => navigateEvidence("member", id, true, opener)}
              onSelectTicket={(id, opener) => navigateEvidence("task", id, true, opener)}
              onActionDone={refreshAfterAction}
              reviveActions={reviveActions}
            />
            {reviveActions.removeReceipts.filter(entry => !selectedMember || entry.target.memberId !== selectedMember.id).map(entry => (
              <div key={entry.target.memberId} className="agent-teams-remove-receipt" data-testid="agent-teams-remove-summary"
                role={entry.receipt === "uncertain" ? "alert" : "status"}>
                <span>{t(`teams.inspector.removeReceipt.${entry.receipt}`, { name: entry.target.name })}</span>
                {entry.receipt !== "pending" && <button type="button" className="agent-teams-timeline-button"
                  onClick={refreshAfterAction}>{t("teams.needsYou.checkStatus")}</button>}
              </div>
            ))}
            {/* 团队运行时控件（cc-haha AgentTeamsRuntimeControls 移植）：暂停/恢复。
                回放（非实时）时 readOnly 不渲染——运行时操作只作用于实时 incarnation。 */}
            {snapshot && (
              <div style={{ padding: "0 16px" }}>
                <AgentTeamsRuntimeControls
                  team={snapshot.team}
                  readOnly={!canControlTeam || !selectionCurrent || !memberModelIdentity}
                  onEditMembers={onEditMembers}
                />
              </div>
            )}
            {snapshot && (
              <div className="agent-teams-timeline" role="group" aria-label={t("teams.timeline")}>
                <span className={`agent-teams-timeline-state${canControlTeam ? " agent-teams-timeline-state--live" : ""}`}>
                  <span
                    className={`agent-teams-timeline-dot${canControlTeam ? " agent-teams-timeline-dot--live" : ""}`}
                    aria-hidden="true"
                  />
                  {timeline.isReplaying ? t("teams.replay") : !canControlTeam ? t("teams.lastKnown") : t("teams.live")}
                </span>
                <span className="agent-teams-timeline-position">
                  {t("teams.snapshotPosition", { index: timeline.selectedIndex + 1, total: timeline.snapshots.length })}
                </span>
                {timeline.isReplaying ? (
                  <>
                    <button
                      type="button"
                      className="agent-teams-timeline-button"
                      onClick={timeline.stepBack}
                      disabled={timeline.selectedIndex <= 0}
                    >
                      {t("teams.stepBack")}
                    </button>
                    <button
                      type="button"
                      className="agent-teams-timeline-button agent-teams-timeline-button--primary"
                      onClick={timeline.togglePlayback}
                      disabled={timeline.latestIndex <= 0}
                      aria-pressed={timeline.playing}
                    >
                      {timeline.playing ? t("teams.pause") : t("teams.play")}
                    </button>
                    <button
                      type="button"
                      className="agent-teams-timeline-button"
                      onClick={timeline.stepForward}
                      disabled={timeline.selectedIndex >= timeline.latestIndex}
                    >
                      {t("teams.stepForward")}
                    </button>
                    <button type="button" className="agent-teams-timeline-button" onClick={timeline.exitReplay}>
                      {t("teams.backToLive")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="agent-teams-timeline-button"
                    onClick={timeline.enterReplay}
                    disabled={timeline.latestIndex <= 0}
                  >
                    {t("teams.replay")}
                  </button>
                )}
              </div>
            )}

            {/* T7 回放控制条：倍速（0.5/1/2/4）+ 滑轨 seek + ←/→ 跳帧 + 帧位置/帧时间。
                实时与回放都挂载——任何时候拖动滑轨都会钉住该帧（进入回放），倍速只
                影响自动播放间隔。只有一格历史时不渲染，避免一条死控件。 */}
            {snapshot && timeline.latestIndex > 0 && (
              <AgentTeamsReplayBar
                selectedIndex={Math.max(0, timeline.selectedIndex)}
                latestIndex={timeline.latestIndex}
                frameAt={snapshot.generatedAt}
                speed={timeline.speed}
                onSpeedChange={timeline.setSpeed}
                onSeek={timeline.seek}
                onStep={(delta) => (delta < 0 ? timeline.stepBack() : timeline.stepForward())}
              />
            )}

            {snapshot && timeline.isReplaying && (
              <p className="scheduled-hint" role="status">{t("teams.replayReadOnly")}</p>
            )}

            {snapshot && timeline.isReplaying && timeline.frameExpired && (
              <p className="scheduled-hint agent-teams-timeline-expired" role="status">{t("teams.frameExpired")}</p>
            )}
            </TeamWorkspaceSection>
            <TeamWorkspaceSection id="tasks" label={t("teams.ticketsHeading")} className="agent-teams-section">
              <h3 className="agent-teams-section-title">{t("teams.ticketsHeading")}</h3>
              <TeamTaskLocator key={teamIdentity ?? ""} snapshot={snapshot}
                disabled={!selectionCurrent || snapshot.team.id !== selected}
                onSelectTask={(id,opener)=>navigateEvidence("task",id,true,opener)}/>
              {/* #58 一键调度：建议只展示，执行需用户两段式确认；workload 拉取失败
                  只降级面板本身，不阻断泳道/编队带/统计头。 */}
              {canControlTeam && selected && (
                <DispatchPanel
                  key={modelIdentityKey ?? teamIdentity}
                  team={selected}
                  addIdentity={selectionCurrent ? memberModelIdentity : null}
                  memberStartMount={memberStartMount}
                  memberStartScope={selectionCurrent ? teamRuntimeScope(snapshot.team) : null}
                  rosterNames={snapshot.members.map(member=>member.name)}
                  onRefreshRoster={refreshAfterAction}
                  assignmentTargets={selectionCurrent && snapshot ? snapshot.members.filter(member=>!member.isLead).map(member=>({name:member.name,memberId:member.id,expectedSessionId:member.sessionId})) : []}
                  snapshotStamp={snapshot?.generatedAt ?? null}
                  ticketSubjects={ticketSubjects}
                />
              )}
              <TaskBoardCanvas
                snapshot={snapshot}
                requestedWidth={boardWidth}
                focusedTicketId={focusedTicketId}
                previousSnapshot={previousSnapshot}
                onSelectTask={(ticketId, opener) => {
                  setTaskMemberDrill(null);
                  setTaskOpener({ scope: teamIdentity, element: opener });
                  setSelectedTicketId(ticketId);
                }}
                formation={(width) => (
                  <FormationBand
                    snapshot={snapshot}
                    width={width}
                    activeMessageId={activeMessageId}
                    onSelectMember={(memberId) => openMemberInspector(memberId)}
                  />
                )}
              />
            </TeamWorkspaceSection>
            <TeamWorkspaceSection id="members" label={t("teams.membersHeading")} className="agent-teams-section">
              <div className="agent-teams-section-head">
                <h3 className="agent-teams-section-title">{t("teams.membersHeading")}</h3>
                {canControlTeam && !memberModelIdentity && <span className="agent-teams-members-idle-hint">{t("teams.memberModel.scopeUnavailable")}</span>}
                {/* #55（忙闲可见，已拍板：自动感知+提示，调度由用户一键确认）：空闲成员
                    名单与未认领派活的降级提示——纯读展示，无动作按钮。 */}
                {idleNames.length > 0 && (
                  <span className="agent-teams-members-idle-hint" title={idleNames.join(", ")}>
                    {t("teams.workload.idleMembers", { names: idleNames.join(", ") })}
                  </span>
                )}
                {orphanCount > 0 && (
                  <span className="agent-teams-members-orphan-hint">
                    {t("teams.workload.unassigned", { count: orphanCount })}
                  </span>
                )}
                <button
                  type="button"
                  className="agent-teams-batch-model"
                  disabled={!canChangeMemberModels || snapshot.members.length === 0}
                  title={!memberModelIdentity ? t("teams.memberModel.scopeUnavailable") : undefined}
                  onClick={() => setModelPanel({ scope: modelIdentityKey, mode: "batch", memberIds: snapshot.members.map((member) => member.id) })}
                >
                  {t("teams.memberModel.batchOpen")}
                </button>
              </div>
              <div ref={setMemberStartMount} className="agent-teams-member-start-mount" />
              <ul className="agent-teams-members">
                {snapshot.members.map((member) => (
                  <li key={member.id} className="agent-teams-member">
                    <button
                      type="button"
                      className="agent-teams-member-chip"
                      aria-pressed={selectedMemberId === member.id}
                      onClick={() => openMemberInspector(member.id)}
                    >
                      <span className={`agent-teams-dot agent-teams-dot--${member.status}`} aria-hidden="true" />
                      <span className="agent-teams-member-name">{member.name}</span>
                      <span className="agent-teams-member-role">{roleLabel(member.role)}</span>
                      <span className="agent-teams-member-status">{t(statusLabelKey(member.status))}</span>
                    </button>
                    <button
                      type="button"
                      className="agent-teams-member-model"
                      disabled={!canChangeMemberModels}
                      title={!memberModelIdentity ? t("teams.memberModel.scopeUnavailable") : undefined}
                      onClick={() => setModelPanel({ scope: modelIdentityKey, mode: "single", memberIds: [member.id] })}
                    >
                      {t("teams.memberModel.change")}
                    </button>
                  </li>
                ))}
              </ul>
              {canChangeMemberModels && memberModelIdentity && modelPanel?.scope === modelIdentityKey && modelPanel && selected && (
                <TeamMemberModelPanel
                  key={JSON.stringify([modelPanel.scope, modelPanel.mode, modelPanel.memberIds])}
                  team={selected}
                  identity={memberModelIdentity}
                  members={snapshot.members.map((member) => ({ id: member.id, name: member.name }))}
                  memberIds={modelPanel.memberIds}
                  mode={modelPanel.mode}
                  cwd={sessionCwd ?? null}
                  onClose={() => setModelPanel(null)}
                />
              )}
            </TeamWorkspaceSection>
            <TeamWorkspaceSection id="activity" label={t("teams.workspace.activity")}>
              <h3 className="agent-teams-section-title">{t("teams.workspace.activity")}</h3>
            <TeamExecutionEvidence
              key={`execution:${teamIdentity ?? ""}:${canControlTeam}`}
              snapshot={snapshot}
              enabled={canControlTeam}
              onInspectMember={(id) => navigateEvidence("member", id)}
              onInspectTask={(id) => navigateEvidence("task", id)}
            />
            <TeamMailboxEvidence
              key={`mailbox-evidence:${modelIdentityKey ?? teamIdentity}:${canControlTeam && selectionCurrent}`}
              team={snapshot.team.id.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase()}
              identity={selectionCurrent ? memberModelIdentity : null}
              enabled={canControlTeam && selectionCurrent}
            />
            <details className="agent-teams-activity-details" key={`activity:${teamIdentity ?? ""}`} data-workspace-expand-on-navigate>
              <summary>{t("teams.overview.activity")}</summary>
              <section className="agent-teams-section" aria-label={t("teams.lanesHeading")}>
                <h3 className="agent-teams-section-title">{t("teams.lanesHeading")}</h3>
                {layout && (
                  <div className="agent-teams-canvas-scroll">
                    <div
                      className="agent-teams-canvas"
                      style={{ width: layout.width, height: layout.height, minWidth: layout.width }}
                    >
                      {/* 跨泳道流向画在编队带的总线上（FormationBand activeMessageId），
                          时间轴这里只保留每个成员的事件节点，避免同一条通道被多根曲线糊住。 */}
                      {layout.lanes.map((lane) => (
                        <div key={lane.memberId} className="agent-teams-lane" style={{ top: lane.y, height: lane.height }}>
                          <span
                            className="agent-teams-lane-label"
                            style={{ width: LANE_LABEL_WIDTH, height: lane.height }}
                          >
                            <span className={`agent-teams-dot agent-teams-dot--${lane.status}`} aria-hidden="true" />
                            <span className="agent-teams-lane-name">{lane.name}</span>
                            <span className="agent-teams-lane-role">{roleLabel(lane.role)}</span>
                          </span>
                          {lane.events.map((event) => (
                            <span
                              key={`${event.seq}-${event.at}-${event.type}`}
                              className={`agent-teams-event agent-teams-event--${event.type}`}
                              style={{ left: event.x, top: event.y - lane.y, width: EVENT_WIDTH, height: EVENT_HEIGHT }}
                              title={event.detail}
                            >
                              <span className="agent-teams-event-type">{t(eventLabelKey(event.type))}</span>
                              <span className="agent-teams-event-detail">{event.detail}</span>
                            </span>
                          ))}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>
              {!timeline.isReplaying && (
                <>
                  {/* #63 占用行（如实展示，缺字段不渲染不编造）：大小/文件数/截断标记/最近活动；
                    usageError 存在才显示失败原因（bytes:null 时不显示大小行——「未知」是噪音，
                    失败原因已如实带出）；ended 且闲置 ≥7 天仅提示（动作只来自生命周期区的
                    用户显式点击）。先收窄 currentTeam 再判可展示性，字段缺失整块跳过。 */}
                {currentTeam && hasDisplayableUsage(currentTeam) && (
                  <div className="agent-teams-usage" data-testid="agent-teams-usage">
                    {currentTeam.usageError && (
                      <span className="agent-teams-usage-error" role="status">
                        {t("teams.usage.usageError", { error: currentTeam.usageError })}
                      </span>
                    )}
                    {typeof currentTeam.bytes === "number" && (
                      <span className="agent-teams-usage-item">
                        {t("teams.usage.bytes", { size: formatTeamBytes(currentTeam.bytes) ?? t("teams.usage.unknown") })}
                      </span>
                    )}
                    {typeof currentTeam.files === "number" && (
                      <span className="agent-teams-usage-item">
                        {t("teams.usage.files", { count: currentTeam.files })}
                        {currentTeam.truncated === true && (
                          <span className="agent-teams-usage-truncated"> · {t("teams.usage.truncated")}</span>
                        )}
                      </span>
                    )}
                    {(() => {
                      const activityDate = formatTeamActivityDate(currentTeam.lastActivityAt, locale);
                      return activityDate ? (
                        <span className="agent-teams-usage-item">{t("teams.usage.lastActivity", { date: activityDate })}</span>
                      ) : null;
                    })()}
                    {shouldNoticeIdleTeam(currentTeam) && (
                      <span className="agent-teams-usage-idle" data-testid="agent-teams-usage-idle">
                        {t("teams.usage.idleNotice", { days: currentTeam.idleDays ?? 0 })}
                      </span>
                    )}
                  </div>
                )}
                </>
              )}
            </details>
            </TeamWorkspaceSection>
          </>
        )}

        {!timeline.isReplaying && (
          <TeamWorkspaceSection id="settings" label={t("teams.workspace.settings")}>
            <h3 className="agent-teams-section-title">{t("teams.workspace.settings")}</h3>
            {canControlTeam && selected && (
              <section className="agent-teams-section" aria-label={t("teams.lifecycle.heading")}>
                <h3 className="agent-teams-section-title">{t("teams.lifecycle.heading")}</h3>
                <p className="scheduled-hint">{t("teams.lifecycle.memberCount", { count: currentMemberCount })}</p>
                <TeamLifecycleActions
                  key={modelIdentityKey ?? teamIdentity}
                  identity={selectionCurrent ? memberModelIdentity : null}
                  onRefresh={refreshAfterAction}
                  team={selected}
                  displayName={currentDisplayName}
                  memberCount={currentMemberCount}
                  onDone={handleLifecycleDone}
                />
              </section>
            )}

          <details className="agent-teams-admin-group" data-workspace-expand-on-navigate>
            <summary className="agent-teams-admin-summary">{t("teams.adminGroup.heading")}</summary>
            <section className="agent-teams-section" aria-label={t("teams.approval.heading")}>
              <h3 className="agent-teams-section-title">{t("teams.approval.heading")}</h3>
              <TeamApprovalModeSettings />
            </section>

            <section className="agent-teams-section" aria-label={t("teams.fallback.heading")}>
              <h3 className="agent-teams-section-title">{t("teams.fallback.heading")}</h3>
              <FallbackSettings />
            </section>

            <section className="agent-teams-section" aria-label={t("teams.quota.heading")}>
              <h3 className="agent-teams-section-title">{t("teams.quota.heading")}</h3>
              <QuotaSettings />
            </section>
          </details>
          </TeamWorkspaceSection>
        )}
      </div>

      {/* 右列：成员检查器（C7）→ 通信流面板（C11，含注入槽位）→ 收起导轨（点击展开）。
          窄屏（≤640px）加 --overlay 与 data-layout="drawer"：几何由样式层改成覆盖式
          抽屉/底部全宽，本组件只负责标出形态。 */}
      {snapshot && (
        <div
          ref={rightDockRef}
          tabIndex={-1}
          className={`agent-teams-right-dock${isMobile && dockOpen ? " agent-teams-right-dock--overlay" : ""}`}
          data-layout={isMobile ? (dockOpen ? "drawer" : "closed") : "side"}
          data-narrow={isMobile ? "true" : undefined}
        >
          {selectedMember ? (
            <AgentTeamsMemberInspector
              key={`${teamIdentity}:${selectedMember.id}`}
              snapshot={snapshot}
              member={selectedMember}
              isLead={selectedMemberIsLead}
              onBack={() => setSelectedMemberId(null)}
              backToTask={taskDetailSuspended}
              onOpenSession={onOpenSession}
              // 跨帧耗时：历史快照 + 当前帧下标。回放时按当前帧截止，实时跟随时为末帧。
              snapshots={timeline.snapshots}
              selectedIndex={timeline.selectedIndex}
              teamName={selected}
              isLive={canControlTeam}
              onActionDone={refreshAfterAction}
              reviveActions={reviveActions}
            />
          ) : null}
          {commOpen && (
            <aside
              ref={commPanelRef}
              tabIndex={-1}
              className="agent-teams-comm-panel"
              data-testid="agent-teams-communication-pane"
              aria-label={t("teams.communication.title")}
              data-narrow={isMobile ? "true" : undefined}
              hidden={Boolean(selectedMember)}
              inert={Boolean(selectedMember)}
            >
              <div className="agent-teams-comm-header">
                <span style={{ fontWeight: "var(--fw-semibold)" }}>{t("teams.communication.title")}</span>
                <button
                  type="button"
                  className="agent-teams-timeline-button"
                  onClick={() => setCommOpen(false)}
                  aria-label={t("teams.communication.close")}
                >
                  ✕
                </button>
              </div>
              <div className="agent-teams-comm-body">
                <AgentTeamsCommunicationFeed
                  key={`communication:${teamIdentity ?? ""}`}
                  snapshot={snapshot}
                  fill
                  visible={!selectedMember}
                  onFocusTask={setFocusedTicketId}
                  onOpenTask={(id, opener) => {
                    if (!selectedMember && selectionCurrent && snapshot.tickets.filter(ticket => ticket.id === id).length === 1) {
                      setTaskMemberDrill(null);
                      setTaskOpener({ scope: teamIdentity, element: opener });
                      setSelectedTicketId(id);
                    }
                  }}
                  onOpenMember={(member, opener) => {
                    if (!selectedMember && selectionCurrent && snapshot.members.filter(candidate => candidate.id === member.id).length === 1) {
                      openMemberInspector(member.id, opener ? { scope: teamIdentity, opener } : undefined);
                    }
                  }}
                  activeMessageId={activeMessageId}
                  focusedTicketId={focusedTicketId}
                />
              </div>
            </aside>
          )}
          {!isMobile && !selectedMember && !commOpen && (
            <button
              type="button"
              ref={commRailRef}
              className="agent-teams-comm-rail"
              data-testid="agent-teams-communication-rail"
              aria-label={t("teams.communication.open")}
              onFocus={() => { commRailFocusIntent.current = true; }}
              onBlur={event => { if (event.relatedTarget) commRailFocusIntent.current = false; }}
              onClick={event => {
                evidenceOpener.current = { scope: teamIdentity, element: event.currentTarget, rail: true };
                setCommOpen(true);
              }}
            >
              <span className="agent-teams-comm-rail-arrow" aria-hidden="true">‹</span>
              <span className="agent-teams-comm-rail-title">{t("teams.communication.title")}</span>
              <span className="agent-teams-comm-rail-count">{messageCount}</span>
              <span
                className={`agent-teams-timeline-dot${canControlTeam ? " agent-teams-timeline-dot--live" : ""}`}
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      )}
      </div>

      {/* C8 任务详情抽屉：点任务卡打开，浮于右下角。 */}
      {snapshot && selectedTicketId && (
        <AgentTeamTaskDetail
          snapshot={snapshot}
          ticketId={selectedTicketId}
          observationMode={timeline.isReplaying ? "historical" : canControlTeam ? "current" : "last-known"}
          recoveryRequest={canControlTeam&&selectionCurrent&&memberModelIdentity&&selected
            ? {team:selected,identity:memberModelIdentity} : undefined}
          onRecoveryActionDone={refreshAfterAction}
          onClose={() => { setTaskMemberDrill(null); setTaskOpener(null); setSelectedTicketId(null); }}
          returnFocusTo={taskOpener?.scope === teamIdentity ? taskOpener?.element : null}
          allowReturnFocus={() => currentTeamIdentityRef.current === teamIdentity}
          onSelectMember={inspectTaskOwner}
          suspended={taskDetailSuspended}
          // 依赖/解锁票可点：抽屉直接切到那张票（同一抽屉，不叠开）。
          onSelectTicket={(id) => { setTaskMemberDrill(null); setSelectedTicketId(id); }}
          dockOpen={dockOpen}
        />
      )}
    </main>
  );
}
