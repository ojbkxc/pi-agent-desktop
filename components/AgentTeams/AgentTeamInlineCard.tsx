"use client";

import { useContext, useEffect, useId, type CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";
import { deriveTeamStripPhase, deriveTeamStripProgress } from "@/hooks/useActiveTeamStrip";
import { TeamConversationContext, teamForRecordedCreation, teamOpeningIdentity } from "./TeamConversationContext";

/**
 * `team_create` 的工具名。与 pi-team 的 `TEAM_CREATE_TOOL_NAME` 一致；
 * MessageView 用它决定「在这个工具调用处渲染内联卡」而不是普通工具行。
 */
export const AGENT_TEAM_CREATE_TOOL_NAME = "team_create";

/**
 * `team_delete` 的工具名（pi-team 删除团队及其全部数据，不可恢复）。
 * MessageView 用它渲染终态卡，隐藏那行原始工具 JSON。
 */
export const AGENT_TEAM_DELETE_TOOL_NAME = "team_delete";

export type AgentTeamInlineCardProps = {
  sessionId?: string;
  requestedTeamName?: string;
  callTimestamp?: number;
  resultTimestamp?: number;
  toolCallId?: string;
  isError?: boolean;
  hasResult?: boolean;
  /** Only results newly recorded during an active turn request a strip refresh. */
  pendingRun?: boolean;
};

/**
 * 阶段（含派生出的 interrupted / failed）→ 界面标签。
 * 正常全部走 `teams.status.*` 词条 —— forming/running/finishing/completed/ended/interrupted
 * 以及 failed 均已三语齐备，且与头部条 `teams.phase.*` 同词（team-lead 已在 key 层对齐）。
 * 因此下表已退化为**纯防御性回退**：仅当某语言缺词条（`t` 原样返回 key）时才用于兜底，
 * 保证任何情况下都不会把 i18n key 渲染到界面（与 AgentTeamsView.roleLabel 同思路）。
 * 保留不删。
 */
const PHASE_FALLBACK: Record<string, string> = {
  forming: "组建中",
  finishing: "收尾中",
  ended: "已结束",
  interrupted: "已中断",
  failed: "失败",
};

/** 取词条；缺失（`t` 原样返回 key）时回退到内置文案，绝不把 i18n key 渲染到界面。 */
function tOr(t: (key: string) => string, key: string, fallback: string): string {
  const label = t(key);
  return label === key ? fallback : label;
}

/** 阶段标签：有词条用词条，缺词条回退内置中文；两者都没有才退回原文（仍不渲染 key）。 */
function resolvePhaseLabel(phase: string, t: (key: string) => string): string {
  return tOr(t, `teams.status.${phase}`, PHASE_FALLBACK[phase] ?? phase);
}

/** 两张团队卡共用的外壳样式（与工具行同族的等宽小卡）。 */
const CARD_SHELL_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
  minWidth: 0,
  padding: "7px 10px",
  border: "var(--hairline) solid var(--border)",
  borderRadius: "var(--radius-md)",
  background: "var(--tool-bg)",
  fontFamily: "var(--font-mono)",
  fontSize: "calc(11px + var(--chat-font-size-offset, 0px))",
  lineHeight: 1.5,
};

/** A recorded creation belongs to the historical message. Only the
 * canonical matching current conversation team may open the existing overlay. */
export function AgentTeamInlineCard(props:AgentTeamInlineCardProps) {
  const {t}=useI18n();
  const navigation=useContext(TeamConversationContext);
  const verificationNoteId=useId();
  const {sessionId,requestedTeamName,callTimestamp,resultTimestamp,toolCallId,isError,hasResult,pendingRun}=props;
  const requestRefresh=navigation?.requestRefresh;
  const navigationSession=navigation?.sessionId;
  useEffect(()=>{
    if(pendingRun&&hasResult&&!isError&&sessionId&&sessionId===navigationSession&&toolCallId&&requestRefresh)
      requestRefresh(sessionId,JSON.stringify([toolCallId,callTimestamp,resultTimestamp]));
  },[pendingRun,hasResult,isError,sessionId,navigationSession,toolCallId,callTimestamp,resultTimestamp,requestRefresh]);
  const snapshot=teamForRecordedCreation(navigation,props);
  const identity=snapshot?teamOpeningIdentity(snapshot):null;
  const derivedPhase=snapshot?deriveTeamStripPhase(snapshot):null;
  const phase=derivedPhase==="none"?(snapshot?.team.status??null):derivedPhase;
  const awaitingVerification=!!identity&&phase!=="ended"&&!!navigation?.verifying;
  const canOpen=!!identity&&phase!=="ended"&&!!navigation&&!awaitingVerification;
  const phaseLabelText=phase?resolvePhaseLabel(phase,t):"";
  const phaseColor=phase==="failed"?"var(--danger)":phase==="interrupted"?"var(--warning)":"var(--accent)";
  const progress=deriveTeamStripProgress(snapshot);
  const memberCount=snapshot?.members.length??0;
  const recordedState=isError?"teams.inline.creationUnconfirmed":hasResult?"teams.inline.recordedUnverified":
    pendingRun?"teams.inline.creating":"teams.inline.resultUnavailable";

  return (
    <div
      data-agent-team-inline-card
      style={CARD_SHELL_STYLE}
    >
      {/* 团队图标：两个小圆点，纯装饰，不使用彩色 emoji。 */}
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true">
        <circle cx="9" cy="8" r="3" />
        <path d="M3 20a6 6 0 0 1 12 0" />
        <circle cx="18" cy="9" r="2.2" />
        <path d="M15 19.5a4.5 4.5 0 0 1 6-4.2" />
      </svg>

      {requestedTeamName&&<span data-agent-team-inline-name className="agent-team-inline-recorded-name">{requestedTeamName}</span>}
      {snapshot ? (
        <>
          {phase && (
            <span
              data-agent-team-inline-phase
              data-agent-team-phase={phase}
              style={{
                flexShrink: 0,
                padding: "1px 7px",
                borderRadius: 999,
                border: `var(--hairline) solid ${phaseColor}`,
                color: phaseColor,
                fontSize: "var(--fs-micro)",
                whiteSpace: "nowrap",
              }}
            >
              {phaseLabelText}
            </span>
          )}

          <span style={{ flexShrink: 0, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
            {t("teams.inline.currentMembers", { count: memberCount })}
          </span>

          <span
            data-agent-team-inline-progress
            style={{ flexShrink: 0, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}
          >
            {`${progress.completed}/${progress.total}`}
          </span>
        </>
      ) : (
        <span data-agent-team-inline-not-started style={{ color: "var(--text-dim)" }}>
          {t(recordedState)}
        </span>
      )}

      {awaitingVerification&&<span id={verificationNoteId} className="agent-team-inline-last-known" role="status">{t("teams.strip.lastKnown")} · {t("teams.strip.checkingCurrent")}</span>}
      <button
        type="button"
        data-agent-team-inline-open
        className="agent-team-inline-open"
        onClick={canOpen&&identity&&navigation ? event=>navigation.openTeam(identity,event.currentTarget) : undefined}
        aria-label={t("teams.inline.openSpecific", {name:requestedTeamName??""})}
        aria-describedby={awaitingVerification?verificationNoteId:undefined}
        disabled={!canOpen&&!awaitingVerification}
        aria-disabled={!canOpen || undefined}
        style={{
          marginLeft: "auto",
          flexShrink: 0,
          display: "inline-flex",
          alignItems: "center",
          gap: 3,
          padding: "2px 8px",
          background: "none",
          border: "none",
          borderRadius: "var(--radius-sm)",
          color: canOpen ? "var(--accent)" : "var(--text-dim)",
          cursor: canOpen ? "pointer" : "not-allowed",
          opacity: canOpen ? 1 : 0.55,
          font: "inherit",
          whiteSpace: "nowrap",
        }}
      >
        {t("teams.inline.open")}
        <span aria-hidden="true">›</span>
      </button>
    </div>
  );
}

/**
 * `team_delete` 工具调用处的终态卡（与 team_create 的内联卡对称）。
 *
 * 删除成功后团队目录被移除、`/api/teams/session/[id]/workbench` 会 404，所以这张卡
 * **不拉数据源**，只表达终态；团队名优先取工具入参 `team_name`，取不到就不显示名
 * （绝不编造）。删除失败（工具报错）时团队其实还在，卡片显示「删除未成功」而不是
 * 「已删除」，避免误导。
 */
export function AgentTeamDeleteCard({ teamName, isError, hasResult }: {
  teamName?: string;
  isError?: boolean;
  hasResult?: boolean;
}) {
  const { t } = useI18n();
  const failed = !!hasResult && !!isError;
  const stateLabel = hasResult
    ? (failed
      ? tOr(t, "teams.inline.deleteFailed", "删除未成功")
      : tOr(t, "teams.inline.deleted", "团队已删除"))
    : "…";
  const stateColor = failed ? "var(--danger)" : "var(--text-dim)";

  return (
    <div data-agent-team-delete-card style={CARD_SHELL_STYLE}>
      {/* 归档/删除图标：纯装饰，不使用彩色 emoji。 */}
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: failed ? "var(--danger)" : "var(--text-muted)" }} aria-hidden="true">
        <path d="M3 6h18" />
        <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      </svg>

      {teamName && (
        <span
          data-agent-team-delete-name
          style={{ color: "var(--text)", fontWeight: "var(--fw-semibold)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 220 }}
        >
          {teamName}
        </span>
      )}

      <span data-agent-team-delete-state style={{ color: stateColor, whiteSpace: "nowrap" }}>
        {stateLabel}
      </span>
    </div>
  );
}
