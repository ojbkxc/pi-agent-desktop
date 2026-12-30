"use client";

import { memo, useMemo, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  DEPTH_COLUMN_TOP,
  HORIZONTAL_PADDING,
  TASK_HEIGHT,
  TASK_WIDTH,
  getTicketUrgency,
  layoutTeamWorkbenchTasks,
  runtimeDependencyBlockers,
  type PositionedTeamTask,
  type TicketUrgency,
} from "@/lib/agent-teams-task-layout";
import { dependencyChain } from "@/lib/agent-teams-dependency-focus";
import { ticketProgress, ticketStalled } from "@/lib/agent-teams-task-progress";
import type { TeamWorkbenchSnapshot, WorkbenchTicket } from "@/lib/agent-teams-swimlane";
import {
  FORMATION_BOTTOM,
  formationBandBottom,
  formationRowCount,
} from "@/lib/agent-teams-formation-layout";
import { formationRequiredWidth } from "./FormationBand";

/**
 * 悬空依赖告警里最多列出几条。超过就截断（末尾用 count 总数告诉用户还有多少），
 * 否则一个批量改 id 的事故会往界面上贴几十行。
 */
const DANGLING_WARNING_LIMIT = 5;

/**
 * 任务卡片的视觉色调：引擎单一紧急度口径（failed 覆盖 completed）。
 * available（可认领）用 warning 提示待认领；assigned（已派未开工）用 info 区分——
 * 两者不能共用 warning，否则「有人负责但没开工」会被看成「没人要」。
 */
export type TaskTone = TicketUrgency;

/**
 * 任务 → CSS 类后缀。urgency 已经蕴含 failed/in_progress 归一，直接派生 class，
 * 不再由画布二次判定，避免与统计头口径分叉。
 */
export function taskToneClass(urgency: TicketUrgency): string {
  return `agent-teams-board-task--${urgency}`;
}

/**
 * 泳道标题 key：depth 0 是根任务，最深层是收尾，中间层按 1 基序号显示。
 * 只有一层时根任务优先（与 cc-haha 一致）。
 */
export function laneTitleKey(depth: number, maxDepth: number): string {
  if (depth === 0) return "teams.boardRoot";
  if (depth === maxDepth) return "teams.boardWrapUp";
  return "teams.boardLayer";
}

/**
 * 五态紧急度计数（互斥），口径与 getTicketUrgency 完全一致；统计头直接复用。
 */
export function countTaskStates(tickets: WorkbenchTicket[]): Record<TicketUrgency, number> {
  const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  const counts: Record<TicketUrgency, number> = {
    failed: 0,
    blocked: 0,
    assigned: 0,
    available: 0,
    running: 0,
    completed: 0,
    cancelled: 0,
    settled: 0,
  };
  for (const ticket of tickets) counts[getTicketUrgency(ticket, byId)] += 1;
  return counts;
}

/**
 * 依赖连线：从依赖任务右缘到被依赖任务左缘的三次贝塞尔曲线。
 * 依赖总在更浅的层（更左），因此曲线始终向右流动。
 */
export function dependencyPath(
  from: Pick<PositionedTeamTask, "x" | "y">,
  to: Pick<PositionedTeamTask, "x" | "y">,
): string {
  const fromX = from.x + TASK_WIDTH;
  const fromY = from.y + TASK_HEIGHT / 2;
  const toX = to.x;
  const toY = to.y + TASK_HEIGHT / 2;
  const middle = fromX + (toX - fromX) / 2;
  return `M ${fromX} ${fromY} C ${middle} ${fromY}, ${middle} ${toY}, ${toX} ${toY}`;
}

/**
 * 一张票上的并发派活（同一张票分给多个成员同时跑）。
 *
 * 为什么需要：票级 urgency / owner 只描述「这张票归谁、最紧急到什么程度」，一张票被
 * 3 个成员并行拆解时，卡片看起来和单派活完全一样——并发被画成了串行。这里按 assignments
 * 统计 running 条数与接手成员名，卡片上给一个如实计数（>1 才渲染）。
 */
export interface TicketConcurrency {
  running: number;
  assignees: string[];
}

/** 票 id → 并发派活信息（只含 running；orders 稳定按 assignments 顺序）。 */
export function ticketConcurrency(tickets: WorkbenchTicket[]): Map<string, TicketConcurrency> {
  const byTicket = new Map<string, TicketConcurrency>();
  for (const ticket of tickets) {
    let running = 0;
    const assignees: string[] = [];
    for (const assignment of ticket.assignments) {
      if (assignment.status !== "running") continue;
      running += 1;
      if (assignment.assignee && !assignees.includes(assignment.assignee)) assignees.push(assignment.assignee);
    }
    if (running > 0) byTicket.set(ticket.id, { running, assignees });
  }
  return byTicket;
}

interface Props {
  snapshot: TeamWorkbenchSnapshot;
  /** 画布至少占满的宽度（容器宽 / 编队带自然宽）；缺省按任务自然宽。 */
  requestedWidth?: number;
  /**
   * 编队带槽位：收到本画布实际宽度后返回要铺在上半区（y 0..410）的节点。
   * 编队带必须与任务泳道共用同一宽度与滚动容器，才真正填掉泳道上方那片空白。
   */
  formation?: (width: number) => ReactNode;
  /**
   * 点击任务卡（可选）：上层用它打开任务详情抽屉。传了才把卡片变成可聚焦的按钮，
   * 未传时保持原样（指针/键盘语义不变，既有渲染断言不受影响）。
   */
  onSelectTask?: (ticketId: string, opener: HTMLElement) => void;
  /**
   * 外部聚焦票（可选）：与画布内部的 hovered/键盘焦点合并，优先级
   * hovered ?? focused ?? 本 prop。命中依赖链的任务卡与连线高亮，链外变暗。
   */
  focusedTicketId?: string | null;
  /**
   * 上一帧快照（可选）：用来判定「刚解锁」——上一帧 urgency=blocked、本帧
   * available 的任务卡会短暂高亮。
   */
  previousSnapshot?: TeamWorkbenchSnapshot;
}

/** 底部图例六项（key 供 data 属性 / CSS，labelKey 由 i18n 渲染）。 */
const LEGEND_ITEMS: ReadonlyArray<{ key: string; labelKey: string }> = [
  { key: "unmet", labelKey: "teams.legend.unmet" },
  { key: "satisfied", labelKey: "teams.legend.satisfied" },
  { key: "running", labelKey: "teams.legend.running" },
  { key: "failed", labelKey: "teams.legend.failed" },
  { key: "cycle", labelKey: "teams.legend.cycle" },
  { key: "flight", labelKey: "teams.legend.flight" },
];

/**
 * 共享任务列表画布（Agent Teams 页任务区）：上半区是编队带（formation 槽位），
 * 下半区按依赖深度分层，每层一条竖向泳道自左向右排列（根任务 → 中间层 → 收尾）。
 * 泳道底板与依赖连线画在同一个 SVG 里、且底板在连线之前，连线才不会被底板遮挡。
 *
 * 宽度口径：画布宽 = max(任务布局宽, 编队带需要的最小宽)。任务布局只看依赖列数，
 * 成员多时编队带会超出画布被裁掉——同一屏里「人多」和「任务多」必须都能看全
 * （见 FormationBand 的 formationRequiredWidth）。
 *
 * 高度口径：编队带按可用宽度**分行**（每行上限 MAX_MEMBERS_PER_ROW），行数增加会把
 * 带底边往下推。任务泳道因此整体下移 formationBandOffset 像素（SVG 内容用 `<g>`
 * 平移、卡片/泳道标题各自加偏移），否则成员第二行起会压在任务卡上。
 */
export const TaskBoardCanvas = memo(function TaskBoardCanvas({
  snapshot,
  requestedWidth = 0,
  formation,
  onSelectTask,
  focusedTicketId = null,
  previousSnapshot,
}: Props) {
  const { t } = useI18n();
  const [hoveredTicketId, setHoveredTicketId] = useState<string | null>(null);
  const [keyboardFocusId, setKeyboardFocusId] = useState<string | null>(null);
  // 合并优先级：鼠标悬停 ?? 键盘焦点 ?? 外部传入。都没有则整张画布不做链路滤镜。
  const effectiveFocus = hoveredTicketId ?? keyboardFocusId ?? focusedTicketId;
  const chain = useMemo(
    () => (effectiveFocus ? dependencyChain(snapshot.tickets, effectiveFocus) : null),
    [snapshot.tickets, effectiveFocus],
  );
  const layout = useMemo(
    () => layoutTeamWorkbenchTasks(snapshot, requestedWidth),
    [snapshot, requestedWidth],
  );
  // 画布宽度：任务布局宽与编队带需要宽取大者（成员多时否则会把成员卡裁在画布外）。
  const canvasWidth = useMemo(
    () => Math.max(layout.width, formationRequiredWidth(snapshot.members.length)),
    [layout.width, snapshot.members.length],
  );
  // 编队带按行排开后比单行更高：任务泳道整体下移这段高度（0 = 单行，行为不变）。
  const formationOffset = useMemo(() => {
    const rows = formationRowCount(Math.max(0, snapshot.members.length - 1), canvasWidth);
    return Math.max(0, formationBandBottom(rows) - FORMATION_BOTTOM);
  }, [snapshot.members.length, canvasWidth]);
  // 画布总高 = 编队带多出来的高度 + 任务层高度。
  const boardHeight = layout.height + formationOffset;
  const membersById = useMemo(
    () => new Map(snapshot.members.map((member) => [member.id, member.name])),
    [snapshot.members],
  );
  // 本帧 / 上一帧的 urgency 口径（同一真源）用于「刚解锁」判定。
  const urgencyNowById = useMemo(() => {
    const byId = new Map(snapshot.tickets.map((ticket) => [ticket.id, ticket]));
    return new Map(snapshot.tickets.map((ticket) => [ticket.id, getTicketUrgency(ticket, byId)]));
  }, [snapshot.tickets]);
  const urgencyBeforeById = useMemo(() => {
    if (!previousSnapshot) return null;
    const byId = new Map(previousSnapshot.tickets.map((ticket) => [ticket.id, ticket]));
    return new Map(
      previousSnapshot.tickets.map((ticket) => [ticket.id, getTicketUrgency(ticket, byId)]),
    );
  }, [previousSnapshot]);
  // 并发口径（同一张票多个成员同时跑）：一次算好，卡片渲染时直接查。
  const concurrencyById = useMemo(() => ticketConcurrency(snapshot.tickets), [snapshot.tickets]);

  /** 卡片在链路里的状态：null=无 focus；true=链内；false=链外。 */
  const chainState = (ticketId: string): boolean | null => {
    if (!chain) return null;
    return chain.has(ticketId);
  };

  if (snapshot.tickets.length === 0) {
    // 编队带展示的是「成员」，与票无关：成员已 spawn 但还没建票的团队也应看到编队带。
    // 只有传了 formation 槽位时才铺画布，否则退回纯空态提示。
    //
    // 文案分两档：团队还没结束 → 「负责人拆解工作后任务会出现在这里」；已经结束
    // （成员都已停下）→ 说实话：这个团队从未用过 team_plan / team_ticket，任务列表
    // 因此是空的。team_create 直接派活是合法且常见的用法，空画布不该让用户以为坏了。
    const settled = snapshot.team.status === "completed" || snapshot.team.status === "ended";
    const emptyText = settled ? t("teams.emptyTasksSettled") : t("teams.emptyTasks");
    if (!formation) {
      return <p className="scheduled-hint agent-teams-board-empty">{emptyText}</p>;
    }
    return (
      <div className="agent-teams-board-scroll">
        <div className="agent-teams-board" style={{ width: canvasWidth, minWidth: canvasWidth, height: boardHeight }}>
          {formation(canvasWidth)}
          <p
            className="scheduled-hint agent-teams-board-empty"
            style={{ position: "absolute", top: DEPTH_COLUMN_TOP + 8 + formationOffset, left: HORIZONTAL_PADDING }}
          >
            {emptyText}
          </p>
        </div>
      </div>
    );
  }

  const maxDepth = Math.max(0, ...layout.lanes.map((lane) => lane.depth));
  const positionedById = new Map(layout.tasks.map((task) => [task.ticket.id, task]));
  const ticketsById = new Map(snapshot.tickets.map(ticket => [ticket.id,ticket]));
  // Both connector and badge presentation use the existing runtime
  // readiness projection, without recalculating it for every edge.
  const runtimeBlockersById = new Map(layout.tasks.map(({ticket})=>[
    ticket.id,new Set(runtimeDependencyBlockers(ticket,ticketsById).map(blocker=>blocker.dependencyId)),
  ]));
  // 同一张票的 dependencies 可能重复（计划文件手写/common case）：去重后建边，
  // 否则 React 会拿到重复 key（重复 SVG path + 控制台警告）。
  const edges = layout.tasks.flatMap((to) => {
    const seen = new Set<string>();
    // Visual planning closure does not establish actual runtime readiness.
    // Build the blocker set once per target, with the same read-only
    // predicate used by its task card and counts.
    const blockers = runtimeBlockersById.get(to.ticket.id)!;
    return to.ticket.dependencies.flatMap((dependencyId) => {
      if (seen.has(dependencyId)) return [];
      seen.add(dependencyId);
      const from = positionedById.get(dependencyId);
      if (!from) return [];
      const inChain = chain !== null && chain.has(dependencyId) && chain.has(to.ticket.id);
      return [{
        key: `${dependencyId}->${to.ticket.id}`,
        path: dependencyPath(from, to),
        satisfied: from.ticket.status === "ended" && !blockers.has(dependencyId) && !blockers.has(null),
        chainActive: chain !== null && inChain,
        chainDimmed: chain !== null && !inChain,
      }];
    });
  });
  // 每层「已完成/总数」一次算好：以前每条泳道都 filter 全表（O(层×票)），
  // 60 张票在快照节奏下每 2s 白算一遍。
  const laneDone = new Map<number, { completed: number; total: number }>();
  for (const task of layout.tasks) {
    const entry = laneDone.get(task.depth) ?? { completed: 0, total: 0 };
    entry.total += 1;
    if (task.urgency === "completed") entry.completed += 1;
    laneDone.set(task.depth, entry);
  }

  return (
    <>
      {layout.hasCycle && (
        <p className="agent-teams-board-cycle-warning" role="status">{t("teams.cycleWarning")}</p>
      )}
      {layout.danglingDependencies.length > 0 && (
        // 两个类名：`cycle-warning` 供样式复用（同一行横幅样式），
        // `dangling-warning` 供语义区分——两者同屏时读屏用户不该拿到两个同名 status 区域。
        <p className="agent-teams-board-cycle-warning agent-teams-board-dangling-warning" role="status">
          {t("teams.danglingWarning", {
            count: layout.danglingDependencies.length,
            list: layout.danglingDependencies
              .slice(0, DANGLING_WARNING_LIMIT)
              .map((item) => `${item.ticketId} → ${item.dependencyId}`)
              // 分隔符走 i18n：写死中文顿号会出现在英文界面上（同一仓其它列表都用逗号）。
              .join(t("common.listSeparator")),
            // 截断必须说出来：`count` 是总数，括号里只有 5 项，不标「还有 N 条」的话
            // 读者会以为悬空边就这几条。传的是**拼好的文本**而不是数字——模板里写着
            // `（{list}{more}）`，丢一个裸数字进去会渲染成 `t4 → ghost4`。
            more: layout.danglingDependencies.length > DANGLING_WARNING_LIMIT
              ? t("teams.danglingWarningMore", { count: layout.danglingDependencies.length - DANGLING_WARNING_LIMIT })
              : "",
          })}
        </p>
      )}
      <div className="agent-teams-board-scroll">
        <div className="agent-teams-board" style={{ width: canvasWidth, minWidth: canvasWidth, height: boardHeight }}>
          {formation?.(canvasWidth)}

          <svg className="agent-teams-board-edges" width={canvasWidth} height={boardHeight} aria-hidden="true">
            {/* 分行后的编队带把任务层整体下移：一次 translate 覆盖泳道底板与依赖连线，
                坐标口径（layout 的 x/y）保持不变。 */}
            <g transform={formationOffset === 0 ? undefined : `translate(0 ${formationOffset})`}>
            {/* 泳道底板画在依赖连线之前 —— 与上游一致，连线压在上面不会被遮住。 */}
            {layout.lanes.map((lane, index) => (
              <g key={`plate-${lane.depth}`} className="agent-teams-board-plate">
                <rect
                  x={lane.x}
                  y={lane.y}
                  width={lane.width}
                  height={lane.height}
                  rx={12}
                  fill={index % 2 === 0 ? "var(--surface)" : "var(--bg-hover)"}
                  fillOpacity={0.62}
                  stroke="var(--separator)"
                />
                <line
                  x1={lane.x + 12}
                  y1={lane.y + 26}
                  x2={lane.x + lane.width - 12}
                  y2={lane.y + 26}
                  stroke="var(--separator)"
                />
              </g>
            ))}
            {edges.map((edge) => (
              <path
                key={edge.key}
                className={`agent-teams-board-edge${edge.satisfied ? " agent-teams-board-edge--done" : ""}`}
                d={edge.path}
                data-chain-active={edge.chainActive ? "true" : undefined}
                data-chain-dimmed={edge.chainDimmed ? "true" : undefined}
              />
            ))}
            </g>
          </svg>

          {layout.lanes.map((lane) => {
            const done = laneDone.get(lane.depth);
            const completed = done?.completed ?? 0;
            const titleKey = laneTitleKey(lane.depth, maxDepth);
            return (
              <div
                key={lane.depth}
                className="agent-teams-board-lane"
                style={{ left: lane.x, top: lane.y + formationOffset, width: lane.width, height: lane.height }}
              >
                <div className="agent-teams-board-lane-head">
                  <span className="agent-teams-board-lane-title">
                    {titleKey === "teams.boardLayer" ? t(titleKey, { layer: lane.depth + 1 }) : t(titleKey)}
                  </span>
                  <span className="agent-teams-board-lane-count">
                    {t("teams.boardCompleted", { completed, total: lane.count })}
                  </span>
                </div>
              </div>
            );
          })}

          {layout.tasks.map((task) => {
            const { ticket } = task;
            const ownerName = ticket.ownerId
              ? membersById.get(ticket.ownerId) ?? ticket.ownerId
              : t("teams.unassigned");
            const progress = ticketProgress(ticket);
            const stalled = ticketStalled(ticket, snapshot.members);
            const inChain = chainState(ticket.id);
            const concurrent = concurrencyById.get(ticket.id);
            // A dependency edge is not necessarily a current blocker.
            // Only a blocked card gets a badge, using the same normal
            // planning/runtime readiness facts as its displayed state.
            const blockedIds = task.urgency === "blocked"
              ? ticket.source === "plan" ? [...new Set(ticket.dependencies)].filter(id=>{
                const dependency=ticketsById.get(id);
                return dependency!==undefined&&dependency.status!=="ended";
              }) : [...(runtimeBlockersById.get(ticket.id)??[])]
              : [];
            const unknownBlockers=blockedIds.includes(null);
            // 「刚解锁」= 上一帧还被依赖卡着、本帧不再被卡——与它落到 available 还是
            // assigned 无关。旧判定写死目标态 `=== "available"`，而计划票几乎都有 owner
            // （解析成功就合成一条派活），解锁后落到 assigned ⇒ 这个瞬时反馈对有主的票
            // **永久不出现**。
            const wasBlocked = urgencyBeforeById?.get(ticket.id) === "blocked";
            const nowBlocked = urgencyNowById.get(ticket.id) === "blocked";
            const justUnlocked = wasBlocked && !nowBlocked;
            const classNames = [
              "agent-teams-board-task",
              taskToneClass(task.urgency),
              task.cycleId === null ? "" : "agent-teams-board-task--cycle",
              justUnlocked ? "agent-teams-board-task--unlocked" : "",
            ].filter(Boolean).join(" ");
            return (
              <article
                key={ticket.id}
                className={classNames}
                data-state={task.urgency}
                data-ticket-id={ticket.id}
                data-cycle={task.cycleId === null ? undefined : task.cycleId}
                data-chain-active={inChain ? "true" : undefined}
                data-chain-dimmed={inChain === false ? "true" : undefined}
                data-just-unlocked={justUnlocked ? "true" : undefined}
                data-concurrent-running={concurrent && concurrent.running > 1 ? concurrent.running : undefined}
                role={onSelectTask ? "button" : undefined}
                tabIndex={onSelectTask ? 0 : undefined}
                onClick={onSelectTask ? event => onSelectTask(ticket.id, event.currentTarget) : undefined}
                onMouseEnter={() => setHoveredTicketId(ticket.id)}
                onMouseLeave={() => setHoveredTicketId((current) => (current === ticket.id ? null : current))}
                onFocus={() => setKeyboardFocusId(ticket.id)}
                onBlur={() => setKeyboardFocusId((current) => (current === ticket.id ? null : current))}
                onKeyDown={onSelectTask ? (event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  onSelectTask(ticket.id, event.currentTarget);
                } : undefined}
                style={{ left: task.x, top: task.y + formationOffset, width: TASK_WIDTH, height: TASK_HEIGHT, cursor: onSelectTask ? "pointer" : undefined }}
              >
                <span className="agent-teams-board-task-head">
                  <span className="agent-teams-board-task-id">#{ticket.id}</span>
                  {stalled && (
                    <span
                      className="agent-teams-board-task-stalled"
                      data-stalled="true"
                      role="img"
                      title={t("teams.task.stalledOwner")}
                      aria-label={t("teams.task.stalledOwner")}
                    />
                  )}
                  {(task.urgency==="cancelled"||task.urgency==="settled")&&(
                    <span className="agent-teams-board-task-terminal" title={t(`teams.stats.${task.urgency}`)}>{t(`teams.stats.${task.urgency}`)}</span>
                  )}
                  <span className="agent-teams-board-task-dot" aria-hidden="true" />
                </span>
                <span className="agent-teams-board-task-subject" title={ticket.subject} style={{ overflowWrap: "anywhere" }}>
                  {ticket.subject}
                </span>
                {progress.mode !== "none" && (
                  <span
                    className="agent-teams-board-task-progress"
                    data-progress={progress.mode}
                    data-percent={progress.mode === "determinate" ? progress.percent : undefined}
                  >
                    {progress.mode === "determinate" && (
                      <span
                        className="agent-teams-board-task-progress-fill"
                        style={{ width: `${progress.percent}%` }}
                      />
                    )}
                  </span>
                )}
                <span className="agent-teams-board-task-foot">
                  <span className="agent-teams-board-task-avatar" aria-hidden="true">{ownerName.slice(0, 1)}</span>
                  {/* minWidth:0：flex 子项默认 min-width:auto，长成员名会顶破卡片右缘
                      （已有 ellipsis 也需要它才生效）。 */}
                  <span className="agent-teams-board-task-owner" style={{ minWidth: 0 }} title={ownerName}>
                    {ownerName}
                  </span>
                  {/* 同一张票多个成员并行：如实给出「N 项进行中」，否则并发被画成串行。 */}
                  {concurrent && concurrent.running > 1 && (
                    <span
                      className="agent-teams-board-task-deps"
                      data-concurrent-running={concurrent.running}
                      style={{ color: "var(--info)", borderColor: "var(--info)" }}
                      title={concurrent.assignees.join(", ")}
                    >
                      {t("teams.workload.running", { count: concurrent.running })}
                    </span>
                  )}
                  {blockedIds.length > 0 && (
                    <span
                      className="agent-teams-board-task-deps"
                      title={unknownBlockers?t("teams.task.dependencyUnverified"):t("teams.dependsOn", { deps: blockedIds.join(", ") })}
                    >
                      {unknownBlockers?t("teams.stats.blocked"):t("teams.boardBlockedBadge", { count: blockedIds.length })}
                    </span>
                  )}
                </span>
              </article>
            );
          })}
        </div>
      </div>

      <div data-testid="agent-teams-legend" className="agent-teams-legend">
        {LEGEND_ITEMS.map((item) => (
          <span key={item.key} className="agent-teams-legend-item" data-legend={item.key}>
            <span className="agent-teams-legend-swatch" aria-hidden="true" />
            {t(item.labelKey)}
          </span>
        ))}
      </div>
    </>
  );
});
