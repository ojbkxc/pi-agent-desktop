"use client";

import { useMemo } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { TeamWorkbenchSnapshot } from "@/lib/agent-teams-swimlane";
import type { TeamStripPhase, TeamStripProgress } from "@/hooks/useActiveTeamStrip";
import { getTicketUrgency } from "@/lib/agent-teams-task-layout";
import { deriveTeamAttentionItems } from "@/lib/agent-teams-attention";
import { teamOpeningIdentityForSession, type TeamOpeningIdentity } from "./TeamConversationContext";

/**
 * 会话头部常驻团队条（B1，对齐 cc-haha 的 header Agent Teams 条）。
 *
 * 渲染：`[Users] Agent Team · 头像堆叠（≤5 +N）· ●阶段 · 完成/总数 · 打开 ›`。
 * 整个条是一个按钮，点击由 `onOpen` 打开团队工作台。
 *
 * - `snapshot === null` 或显示态为 `none`（含未进成员就取消的团队）→ 渲染 null，不占位；
 * - 头像为成员首字母/首字的圆形堆叠，不引外部资源（配色走 `agent-team-strip-avatar--{color}` 类，由 CSS 提供）；
 * - 阶段点类名 `agent-team-strip-dot--{phase}`：running 脉冲、interrupted 黄、failed 红等由 CSS 提供；
 * - `compact`（窄屏）隐藏重复的通用标签、压缩头像，保留团队名、文字阶段/任务进度。
 *
 * 样式不在本文件内联——统一交给 `agent-team-strip` 前缀的 CSS（由 lead 添加），
 * 以免内联样式压过主题规则。
 */
const MAX_AVATARS = 5;

interface Props {
  snapshot: TeamWorkbenchSnapshot | null;
  /** 显示态（由 useActiveTeamStrip 派生）。 */
  phase: TeamStripPhase;
  progress: TeamStripProgress;
  /** Source conversation and its exact verified opening identity. */
  sourceSessionId: string|null;
  onOpen: (trigger: HTMLButtonElement, identity:TeamOpeningIdentity, focusAttention:boolean) => void;
  /** 窄屏紧凑档。 */
  compact?: boolean;
  /** 拉取失败/超时信息（来自 useActiveTeamStrip）；非空时渲染可见提示。 */
  error?: string | null;
  verifying?: boolean;
}

/** 成员头像字：取名称首字符，拉丁首字母大写；空名回退 "?"。 */
function initialOf(name: string): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "?";
  return trimmed.slice(0, 1).toUpperCase();
}

/**
 * 阶段标签键：正常走 `teams.phase.{phase}`（forming/running/finishing/completed/
 * ended/interrupted 三语齐备）；**failed 没有 teams.phase 词条**，复用成员态的
 * `teams.status.failed`（"失败"/"Failed"），避免把键名渲染到界面。
 */
function phaseLabelKey(phase: TeamStripPhase): string {
  return phase === "failed" ? "teams.status.failed" : `teams.phase.${phase}`;
}

export function AgentTeamStrip({ snapshot, phase, progress, sourceSessionId, onOpen, compact = false, error = null, verifying = false }: Props) {
  const { t } = useI18n();
  const attention=useMemo(()=>deriveTeamAttentionItems(snapshot),[snapshot]);
  const openingIdentity=teamOpeningIdentityForSession(snapshot,sourceSessionId);
  // teams.loadFailed 已含「正在重试…」：失败时条不应静默消失，用户要能看到卡在哪。
  const errorText = error ? t("teams.loadFailed") : null;

  // 无快照 / 未进成员就取消的团队：不渲染，不占位。但**拉取失败**是另一种情况——此时
  // 没有快照可展示，仍给一条可见的错误提示，避免团队条莫名消失。
  if (!snapshot || phase === "none") {
    if (!errorText) return null;
    return (
      <span
        className="agent-team-strip agent-team-strip--error"
        role="status"
        data-testid="agent-team-strip-error"
        title={error ?? undefined}
      >
        <span className="agent-team-strip-error-text">{errorText}</span>
      </span>
    );
  }

  const members = snapshot.members;
  const shown = members.slice(0, compact ? 3 : MAX_AVATARS);
  const overflow = members.length - shown.length;
  const phaseLabel = t(phaseLabelKey(phase));
  // cc-haha titles the strip with `team.name`: with more than one team on the
  // machine, "Agent Team · 并行执行" alone does not say which one this session
  // belongs to. Falls back to the open hint when the name is missing.
  const teamName = snapshot.team.name?.trim() || t("teams.strip.label");
  const byId = new Map(snapshot.tickets.map((ticket) => [ticket.id, ticket]));
  const blocked = snapshot.tickets.filter((ticket) => getTicketUrgency(ticket, byId) === "blocked").length;
  const blockedLabel = blocked > 0 ? t("teams.boardBlockedBadge", { count: blocked }) : null;
  const progressLabel = t("teams.strip.tasks", { completed: progress.completed, total: progress.total });
  const staleLabel = errorText||verifying ? t("teams.strip.lastKnown") : null;
  const staleDetail=verifying?t("teams.strip.checkingCurrent"):errorText;
  const attentionLabel=attention.length>0?t("teams.strip.attention",{count:attention.length}):null;
  const highAttention=attention.some(item=>item.severity==="high");
  const unavailableLabel=!openingIdentity?t("teams.strip.identityUnavailable"):null;
  const label = [openingIdentity?t("teams.strip.openWorkbench"):unavailableLabel, staleLabel, verifying?staleDetail:null, teamName, phaseLabel, progressLabel, blockedLabel,attentionLabel]
    .filter(Boolean).join(" · ");

  return (
    <button
      type="button"
      className={`agent-team-strip agent-team-strip--${phase}${compact ? " agent-team-strip--compact" : ""}${staleLabel ? " agent-team-strip--stale" : ""}`}
      disabled={!openingIdentity}
      onClick={(event) => {if(openingIdentity)onOpen(event.currentTarget,openingIdentity,!!attentionLabel&&!errorText&&!verifying);}}
      title={label}
      aria-label={label}
    >
      <svg
        className="agent-team-strip-icon"
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
        <path d="M16 3.13a4 4 0 0 1 0 7.75" />
      </svg>
      <span className="agent-team-strip-name" title={teamName}>
        <span className="agent-team-strip-label">{t("teams.strip.label")} · </span>{teamName}
      </span>
      <span className="agent-team-strip-avatars" aria-hidden="true">
        {shown.map((member) => (
          <span
            key={member.id}
            className={`agent-team-strip-avatar agent-team-strip-avatar--${member.color}`}
            title={member.name}
          >
            {initialOf(member.name)}
          </span>
        ))}
        {overflow > 0 && (
          <span className="agent-team-strip-avatar agent-team-strip-avatar--overflow">{`+${overflow}`}</span>
        )}
      </span>
      <span className="agent-team-strip-phase">
        <span
          className={`agent-team-strip-dot agent-team-strip-dot--${phase}`}
          aria-hidden="true"
        />
        <span className="agent-team-strip-phase-label">{phaseLabel}</span>
      </span>
      <span className="agent-team-strip-progress">{progressLabel}</span>
      {blockedLabel && <span className="agent-team-strip-blocked">{blockedLabel}</span>}
      {attentionLabel&&<span className={`agent-team-strip-attention${highAttention?" agent-team-strip-attention--high":""}`}>{attentionLabel}</span>}
      {unavailableLabel&&<span className="agent-team-strip-stale">{unavailableLabel}</span>}
      {staleLabel && <span className="agent-team-strip-stale" title={error ?? undefined}>{staleLabel} · {staleDetail}</span>}
      {openingIdentity&&<span className="agent-team-strip-open" aria-hidden="true">
        {t("teams.strip.open")}
        <span className="agent-team-strip-open-chevron"> ›</span>
      </span>}
    </button>
  );
}
