"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { TaskAssignmentHistory, type TaskObservationMode } from "./TaskAssignmentHistory";
import { AssignmentCustodyRecoveryPanel } from "./AssignmentCustodyRecoveryPanel";
import { validRecoveryAvailabilityRequest, type RecoveryAvailabilityRequest } from "@/lib/team-contract/assignment-custody-recovery";
import { useIsMobile } from "@/hooks/useIsMobile";
import { getTicketUrgency, runtimeDependencyBlockers, type TicketUrgency } from "@/lib/agent-teams-task-layout";
import { resolveTicketOwner } from "@/lib/agent-teams-owner";
import type { TeamWorkbenchSnapshot } from "@/lib/agent-teams-swimlane";

/** 票态（紧急度）→ 复用既有词条键（与成员检查器同一口径）。 */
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

/** 抽屉切换到「低位全宽」形态的视口宽度门槛（与 useIsMobile / globals.css 同值）。 */
export const TASK_DETAIL_NARROW_BREAKPOINT = 640;
/** 宽屏抽屉宽度。 */
export const TASK_DETAIL_WIDTH = 360;

/**
 * 抽屉右偏移的夹取（纯函数，便于单测；css.md P2 #7）：
 * 抽屉宽 360，左边缘至少留 8px ⇒ right ≤ 视口 − 368。原实现的偏移量完全不夹——
 * 375×667 下 left ≈ −52px（标题与 ✕ 出屏），通信栏打开时 right:396 直接把抽屉
 * 推到屏幕外；768 宽 + dockOpen 只剩 12px，700 宽已为负。
 */
export function clampTaskDetailRight(dockOpen: boolean, viewportWidth: number): number {
  // 左边缘至少留 8px：right ≤ 视口 − (抽屉宽 + 8)。
  return Math.max(8, Math.min(dockOpen ? 396 : 68, viewportWidth - TASK_DETAIL_WIDTH - 8));
}

/**
 * 抽屉几何：窄视口走左右各 8、底部 8 的全宽低位抽屉（窄屏上不再让位于右侧通信栏，
 * 抽屉本身是全宽浮层）；宽视口维持右下角形态，但右偏移按视口夹取。
 */
export function taskDetailDrawerGeometry(
  narrow: boolean,
  dockOpen: boolean,
  viewportWidth: number,
): { left: number | "auto"; right: number | "auto"; bottom: number; width: number | "auto"; maxWidth: string } {
  if (narrow || viewportWidth <= TASK_DETAIL_NARROW_BREAKPOINT) {
    return { left: 8, right: 8, bottom: 8, width: "auto", maxWidth: "none" };
  }
  return {
    left: "auto",
    right: clampTaskDetailRight(dockOpen, viewportWidth),
    bottom: 16,
    width: TASK_DETAIL_WIDTH,
    maxWidth: "min(360px, calc(100vw - 16px))",
  };
}

export interface AgentTeamTaskDetailProps {
  snapshot: TeamWorkbenchSnapshot;
  /** 被选中的票 id；票已从快照消失时保留抽屉并告知用户。 */
  ticketId: string;
  /** 关闭抽屉。 */
  onClose: () => void;
  /** 点负责人 → 打开该成员检查器（可选）。 */
  onSelectMember?: (memberId: string) => void;
  /** 点依赖 / 解锁里的票 id → 切到那张票的详情（可选；缺省时按钮禁用）。 */
  onSelectTicket?: (ticketId: string) => void;
  /** 右列是否展开（决定抽屉的右偏移，避免压住右列）。 */
  dockOpen?: boolean;
  /** Exact trigger supplied by the originating UI; never a selector by task ID. */
  returnFocusTo?: HTMLElement | null;
  /** Parent-owned scope guard for focus restoration after a team change. */
  allowReturnFocus?: () => boolean;
  /** Temporarily hide the exact mounted detail while inspecting its owner. */
  suspended?: boolean;
  /** Snapshot evidence only; never infer live worker state from a replay. */
  observationMode?: TaskObservationMode;
  /** Exact live identity; no recovery panel for replay or stale observations. */
  recoveryRequest?: RecoveryAvailabilityRequest;
  onRecoveryActionDone?: () => void;
}

/**
 * 任务详情抽屉的**内容**（非门户）：纯展示，数据全部来自当前快照；关闭由上层把
 * selectedTicketId 置空。抽出来是为了能在无 DOM 的 SSR 测试里直接渲染并断言
 * 内容与几何（门户包装 `AgentTeamTaskDetail` 依赖 `document`，SSR 渲不出任何东西）。
 */
export function AgentTeamTaskDetailBody({
  snapshot,
  ticketId,
  onClose,
  onSelectMember,
  onSelectTicket,
  dockOpen = false,
  returnFocusTo = null,
  allowReturnFocus,
  suspended = false,
  observationMode = "last-known",
  recoveryRequest, onRecoveryActionDone,
}: AgentTeamTaskDetailProps) {
  const { t } = useI18n();
  const asideRef = useRef<HTMLElement>(null);
  const suspendedRef = useRef(suspended);
  const ownerReturnRef = useRef<{ element: HTMLButtonElement; ticketId: string; memberId: string; scrollTop: number } | null>(null);
  // 窄屏形态由共享断点 hook 提供（SSR 首帧按宽屏渲染，portal 挂载后才出现）。
  const narrow = useIsMobile();
  // 非模态抽屉的焦点归还（a11y.md P2）：打开前谁有焦点（任务卡），关闭后若焦点
  // 仍在抽屉内或已掉到 body 就还给它。与 focusModalPanel 的归还条件同一口径：
  // 用户中途把焦点移到别处就不抢。
  const openerRef = useRef<HTMLElement | null>(null);
  const explicitOpenerRef = useRef(returnFocusTo);
  const allowReturnFocusRef = useRef(allowReturnFocus);
  allowReturnFocusRef.current = allowReturnFocus;
  useLayoutEffect(() => {
    explicitOpenerRef.current = returnFocusTo;
    if (returnFocusTo) openerRef.current = returnFocusTo;
  }, [returnFocusTo]);

  // 打开即聚焦（键盘可达）：抽屉非模态，只需把焦点落到本面板，Esc 即可关闭。
  useLayoutEffect(() => {
    openerRef.current = explicitOpenerRef.current ?? (typeof document === "undefined"
      ? null
      : document.activeElement as HTMLElement | null);
    const openedAside = asideRef.current;
    if (!suspendedRef.current) openedAside?.focus({ preventScroll: true });
    return () => {
      const opener = openerRef.current;
      if (suspendedRef.current || allowReturnFocusRef.current?.() === false
        || !opener || !opener.isConnected) return;
      const active = typeof document === "undefined" ? null : document.activeElement;
      const stillOurs = active === null || active === document.body
        || Boolean(openedAside?.contains(active));
      if (stillOurs) opener.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    const wasSuspended = suspendedRef.current;
    suspendedRef.current = suspended;
    if (!wasSuspended || suspended) return;
    const panel = asideRef.current;
    const prior = ownerReturnRef.current;
    ownerReturnRef.current = null;
    if (!panel) return;
    const scroller = panel.querySelector("[data-task-detail-body]");
    if (scroller && prior?.ticketId === ticketId) scroller.scrollTop = prior.scrollTop;
    // A live update may replace the owner while reading their inspector.
    // Only the precise surviving control for the same task/member may receive
    // focus; otherwise fall back to the current detail, never a different owner.
    if (prior?.ticketId === ticketId && prior.element.isConnected
      && panel.contains(prior.element) && !prior.element.disabled
      && prior.element.dataset.taskOwnerId === prior.memberId) {
      prior.element.focus({ preventScroll: true });
    } else panel.focus({ preventScroll: true });
  }, [suspended, ticketId]);

  const ticket = useMemo(
    () => snapshot.tickets.find((candidate) => candidate.id === ticketId) ?? null,
    [snapshot.tickets, ticketId],
  );
  const ticketsById = useMemo(() => new Map(snapshot.tickets.map((item) => [item.id, item])), [snapshot.tickets]);
  // 负责人解析：显式 ownerId 优先；缺失时从 assignments / 派工消息回填并标记 inferred。
  const ownerResolution = useMemo(
    () => (ticket ? resolveTicketOwner(ticket, snapshot.members, snapshot.messages) : null),
    [snapshot.members, snapshot.messages, ticket],
  );
  // 负责人成员（用于状态与「打开成员」）；回填得到的 id 同样能解析到成员。
  const owner = useMemo(
    () => (ownerResolution?.memberId
      ? snapshot.members.find((member) => member.id === ownerResolution.memberId) ?? null
      : null),
    [snapshot.members, ownerResolution],
  );
  // 负责人自身已停止/失败：票没人推进，抽屉要提示「负责人未在工作」。
  const ownerStalled = Boolean(
    owner && (owner.status === "failed" || owner.status === "parked" || owner.status === "aborted"),
  );
  // 解锁：依赖本票的其它票（谁的 dependencies 含本票 id）。
  const unblocks = useMemo(
    () => snapshot.tickets.filter((candidate) => candidate.dependencies.includes(ticketId)).map((candidate) => candidate.id),
    [snapshot.tickets, ticketId],
  );

  // Jumping within the same drawer can remove the focused dependency button.
  // Move focus to the new task, not to body / the app's global keyboard handler.
  // Skip the initial mount because the mount useLayoutEffect already focuses
  // the drawer; a delayed passive effect can steal focus from user actions.
  const prevTicketIdRef = useRef(ticketId);
  useEffect(() => {
    if (prevTicketIdRef.current === ticketId) return;
    prevTicketIdRef.current = ticketId;
    if (!suspendedRef.current) asideRef.current?.focus({ preventScroll: true });
    const scroller = asideRef.current?.querySelector("[data-task-detail-body]");
    if (scroller) scroller.scrollTop = 0;
  }, [ticketId]);

  const urgency = ticket ? getTicketUrgency(ticket, ticketsById) : null;
  const deps = ticket?.dependencies ?? [];
  const runtimeBlockers = ticket ? runtimeDependencyBlockers(ticket,ticketsById) : [];

  const chip = (label: string, ids: string[]) => (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
      <span className="agent-teams-member-role">{label}:</span>
      {ids.length > 0 ? (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
          {ids.map((id) => (
            <button
              key={id}
              type="button"
              data-jump-ticket={id}
              onClick={() => onSelectTicket?.(id)}
              disabled={!onSelectTicket || !ticketsById.has(id)}
              title={!ticketsById.has(id) ? t("teams.task.missing") : undefined}
              aria-label={ticketsById.has(id) ? t("teams.task.jumpTo", { ticket: `#${id}` }) : `#${id}: ${t("teams.task.missing")}`}
              style={{
                border: "none",
                background: "none",
                padding: 0,
                fontFamily: "var(--font-mono)",
                color: onSelectTicket && ticketsById.has(id) ? "var(--accent)" : "var(--text-muted)",
                cursor: onSelectTicket && ticketsById.has(id) ? "pointer" : "default",
                font: "inherit",
              }}
            >
              #{id}{!ticketsById.has(id) && <> · {t("teams.task.missingReference")}</>}
            </button>
          ))}
        </span>
      ) : (
        <span style={{ fontFamily: "var(--font-mono)" }}>—</span>
      )}
    </span>
  );

  const geometry = taskDetailDrawerGeometry(
    narrow,
    dockOpen,
    typeof window === "undefined" ? 1024 : window.innerWidth,
  );

  return (
    <aside
      ref={asideRef}
      className="agent-teams-task-detail"
      data-testid="agent-teams-task-detail"
      data-task-id={ticketId}
      data-narrow={narrow ? "true" : undefined}
      aria-label={t("teams.task.heading")}
      hidden={suspended}
      inert={suspended}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !suspended) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
      style={{
        // 门户到 document.body 后用 fixed 定位：原实现是 absolute，被祖先
        // `.scheduled-view`（absolute + z 30，overflow 由本视图内联成 hidden）的裁剪盒
        // 裁掉，且其层叠上下文把抽屉压到顶栏（--z-chrome=90）之下（裁切与封顶是两条
        // 独立机制，见组件注释）。fixed 以视口为包含块，门户后不再受祖先影响。
        // 几何交给 taskDetailDrawerGeometry：窄屏全宽低位、宽屏偏移夹取（css.md P2 #7）。
        position: "fixed",
        right: geometry.right,
        left: geometry.left,
        bottom: geometry.bottom,
        width: geometry.width,
        maxWidth: geometry.maxWidth,
        maxHeight: "calc(100dvh - 32px)",
        boxSizing: "border-box",
        display: suspended ? "none" : "flex",
        flexDirection: "column",
        zIndex: "var(--z-popover)",
        border: "var(--hairline) solid var(--border)",
        borderRadius: "var(--radius-lg)",
        background: "var(--bg-panel)",
        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.18)",
        padding: 14,
        outline: "none",
      }}
      role="dialog"
    >
      <div style={{ display: "flex", alignItems: "flex-start", gap: 10, flex: "none" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontFamily: "var(--font-mono)", color: "var(--text-dim)", fontSize: "var(--fs-micro)", overflowWrap: "anywhere" }}>
            #{ticketId}{urgency && <> · {t(ticketStateLabelKey(urgency))}</>}
          </div>
        </div>
        {ticket && ticket.assignments.length>0 && (
          <button type="button" className="agent-teams-timeline-button"
            onClick={()=>{
              const evidence=asideRef.current?.querySelector<HTMLElement>("[data-testid='task-assignment-history']");
              evidence?.scrollIntoView({block:"start"});
              evidence?.focus({preventScroll:true});
            }}>{t("teams.task.resultJump")}</button>
        )}
        <button
          type="button"
          className="agent-teams-timeline-button"
          onClick={onClose}
          aria-label={t("teams.task.close")}
          style={{ flex: "none" }}
        >
          ✕
        </button>
      </div>

      <div data-task-detail-body role={ticket ? "region" : undefined}
        aria-label={ticket ? ticket.subject || t("teams.task.heading") : undefined}
        tabIndex={ticket ? 0 : undefined}
        style={{ overflowY: "auto", minHeight: 0, overflowWrap: "anywhere" }}>
        {ticket ? (
          <>
            <h3 style={{ margin: "4px 0 0", fontSize: "var(--fs-body)", fontWeight: "var(--fw-semibold)", lineHeight: 1.35 }}>
              {ticket.subject}
            </h3>
            {ticket.description && (
              <p
                style={{
                  margin: "10px 0 0",
                  whiteSpace: "pre-wrap",
                  fontSize: "var(--fs-small)",
                  color: "var(--text-muted)",
                  overflowWrap: "anywhere",
                }}
              >
                {ticket.description}
              </p>
            )}

            <div
              style={{
                marginTop: 12,
                paddingTop: 12,
                borderTop: "var(--hairline) solid var(--border)",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                fontSize: "var(--fs-small)",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                <span className="agent-teams-member-role">{t("teams.task.owner")}:</span>
                {ownerResolution?.memberId ? (
                  <button
                    type="button"
                    data-task-owner-id={owner?.id}
                    onClick={event => {
                      // Never navigate to a member absent from this snapshot.
                      if (!owner || suspended || !onSelectMember) return;
                      ownerReturnRef.current = {
                        element: event.currentTarget, ticketId, memberId: owner.id,
                        scrollTop: asideRef.current?.querySelector("[data-task-detail-body]")?.scrollTop ?? 0,
                      };
                      onSelectMember?.(owner.id);
                    }}
                    disabled={!onSelectMember || !owner || suspended}
                    title={!owner ? t("teams.task.missingMember") : undefined}
                    style={{
                      border: "none",
                      background: "none",
                      padding: 0,
                      color: onSelectMember && owner ? "var(--accent)" : "var(--text-muted)",
                      cursor: onSelectMember && owner ? "pointer" : "default",
                      font: "inherit",
                    }}
                  >
                    {ownerResolution.memberName ?? ownerResolution.memberId}{!owner && <> · {t("teams.task.missingReference")}</>}
                  </button>
                ) : (
                  <span>{t("teams.unassigned")}</span>
                )}
                {ownerResolution?.inferred && (
                  <span
                    className="agent-teams-task-badge agent-teams-task-badge--inferred"
                    data-testid="agent-teams-task-inferred-owner"
                    style={{
                      border: "var(--hairline) solid var(--info)",
                      color: "var(--info)",
                      borderRadius: 999,
                      padding: "0 6px",
                      fontSize: "var(--fs-micro)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t("teams.task.inferredOwner")}
                  </span>
                )}
                {ownerStalled && (
                  <span
                    className="agent-teams-task-badge agent-teams-task-badge--stalled"
                    data-testid="agent-teams-task-stalled-owner"
                    style={{
                      border: "var(--hairline) solid var(--warning)",
                      color: "var(--warning)",
                      borderRadius: 999,
                      padding: "0 6px",
                      fontSize: "var(--fs-micro)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t("teams.task.stalledOwner")}
                  </span>
                )}
              </span>
              {chip(t("teams.task.dependsOn"), deps)}
              {ticket.source !== "plan" && ticket.status !== "ended" && (
                <section className="agent-teams-runtime-dependency-evidence" data-testid="runtime-dependency-evidence"
                  aria-label={t("teams.task.runtimePrerequisites")}>
                  <strong>{t("teams.task.runtimePrerequisites")}</strong>
                  {runtimeBlockers.length > 0 ? <ul>
                    {runtimeBlockers.map(blocker=>(
                      <li key={JSON.stringify(blocker)}>{
                        blocker.state === "unverified" ? t("teams.task.dependencyUnverified")
                          : blocker.state === "missing" ? t("teams.task.dependencyMissing",{id: blocker.dependencyId ?? ""})
                          : blocker.state === "plan_only" ? t("teams.task.dependencyPlanOnly",{id: blocker.dependencyId ?? ""})
                          : t("teams.task.dependencyOpen",{id: blocker.dependencyId ?? ""})
                      }</li>
                    ))}
                  </ul> : <p>{t("teams.task.dependencyClear")}</p>}
                  <p>{t("teams.task.dependencyClosure")}</p>
                </section>
              )}
              {chip(t("teams.task.unblocks"), unblocks)}
            </div>
            <TaskAssignmentHistory key={JSON.stringify([snapshot.team.id,snapshot.team.incarnationId,ticket.id])}
              ticket={ticket} mode={observationMode}/>
            {!suspended&&observationMode==="current"&&recoveryRequest&&validRecoveryAvailabilityRequest(recoveryRequest)&&ticket.source!=="plan"&&ticket.assignments.length>0&&
              <AssignmentCustodyRecoveryPanel
                key={JSON.stringify([recoveryRequest.team,recoveryRequest.identity.incarnationId,recoveryRequest.identity.leadSessionId,ticket.id])}
                request={recoveryRequest} ticket={ticket} members={snapshot.members} onActionDone={onRecoveryActionDone}/>}
          </>
        ) : <p role="status">{t("teams.task.missing")}</p>}
      </div>
    </aside>
  );
}

/**
 * 任务详情抽屉（C8）：点任务卡 → 右下角浮层显示负责人 / 依赖（本票依赖谁）/ 解锁（谁依赖本票）。
 *
 * **门户到 `document.body`**：工作台 `AgentTeamsView` 挂在 `.scheduled-view`
 * （`position:absolute` + `z-index:var(--z-sticky)`=30）里；该类自己只声明
 * `overflow-y:auto`，本视图再用内联 `style={{overflow:"hidden"}}` 把两轴都收成裁剪盒。
 * 准确的机制有两条（实测：把竞争侧栏降到 z-index:1、低于该容器的 30 后探针定位）：
 *   1. `absolute` 后代（本组件的原实现）：**同时**被祖先的层叠上下文封顶（压不过顶栏
 *      --z-chrome=90）**和**被祖先的 overflow 裁剪盒裁切——越界的 absolute 探针命中侧栏。
 *   2. `fixed` 后代：**不被**祖先 overflow 裁切（包含块是视口，除非某祖先建立了包含块
 *      transform/filter/will-change/contain），但**仍被**祖先层叠上下文封顶——越界的
 *      fixed 探针命中它自己，可证明裁切与封顶是两件独立的事。
 * 所以门户解决的是「封顶 + 裁剪」两颗钉子：脱离该子树后，`fixed` 定位才真正以视口为
 * 包含块。只抬高 `.scheduled-view` 的 z-index 会让整页盖住顶栏，不可取。
 *
 * SSR/首帧：服务端没有 `document`，挂载前渲染空（客户端组件；AppShell 以 ssr:false
 * 动态加载本视图，首帧空白不可见）。内容本身在 `AgentTeamTaskDetailBody`，便于 SSR 测试。
 */
export function AgentTeamTaskDetail(props: AgentTeamTaskDetailProps) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted || typeof document === "undefined") return null;
  return createPortal(<AgentTeamTaskDetailBody {...props} />, document.body);
}
