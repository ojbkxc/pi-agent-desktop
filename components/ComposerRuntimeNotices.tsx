"use client";

import type { ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";

/** The Pi-owned steer/follow-up queue is separate from the editable desktop
 * outbox; this component only displays acknowledged entries and recalls them. */
export function ComposerDeliveredQueue({ steering, followUp, onRecall }: {
  steering: readonly string[];
  followUp: readonly string[];
  onRecall?: () => void;
}) {
  const { t } = useI18n();
  const count = steering.length + followUp.length;
  if (!count) return null;
  return (
    <div className="composer-delivered-queue">
      <div className="composer-delivered-queue-heading">
        <span>{t("chat.queued", { count })}</span>
        {onRecall && (
          <button type="button" className="composer-queue-recall" onClick={onRecall} title={t("chat.recallTitle")}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m9 14-5-5 5-5m11 16v-7a4 4 0 0 0-4-4H4" />
            </svg>
            {t("chat.recall")}
          </button>
        )}
      </div>
      <div role="list" aria-label={t("chat.queued", { count })}>
        {steering.map((message,i) => <QueueRow key={`steer-${i}`} kind="steer" label={t("chat.steer")} text={message}/>)}
        {followUp.map((message,i) => <QueueRow key={`followup-${i}`} kind="follow-up" label={t("chat.followUp")} text={message}/>)}
      </div>
    </div>
  );
}
function QueueRow({ kind, label, text }: { kind: "steer" | "follow-up"; label:string; text:string }) {
  return (
    <div className="composer-delivered-queue-row" role="listitem" title={text}>
      <span className="composer-delivered-queue-tag" data-kind={kind}>{label}</span>
      <span className="composer-delivered-queue-message">{text}</span>
    </div>
  );
}

interface NoticesProps {
  retry?: {attempt:number;maxAttempts:number;errorMessage?:string} | null;
  onAbortRetry?: () => void;
  branchSummaryPending: boolean;
  onAbortBranchSummary?: () => void;
  compactResultText: string|null;
  compactNotice?: string|null;
  compactError?: string|null;
}
function Notice({tone,children,action,icon,role="status"}: {
  tone:"warning"|"success"|"neutral"|"error"; children:ReactNode; action?:ReactNode; icon?:ReactNode; role?:"status"|"alert";
}) {
  return (
    <div className="composer-runtime-notice" data-tone={tone} role={role}>
      {icon && <span className="composer-runtime-notice-icon" aria-hidden="true">{icon}</span>}
      <span className="composer-runtime-notice-copy" style={tone==="error"?{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}:undefined}>{children}</span>
      {action}
    </div>
  );
}
function NoticeIcon({kind}: {kind:"retry"|"branch"|"check"|"info"}) {
  const path = kind==="retry" ? "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5"
    : kind==="branch" ? "M6 6v9m12-6a9 9 0 0 1-9 9"
    : kind==="check" ? "m3 12 6 6 12-12" : "M12 10v5m0-8h.01";
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    {kind==="branch"&&<><circle cx="6" cy="3" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/></>}
    {kind==="info"&&<circle cx="12" cy="12" r="10"/>}<path d={path}/>
  </svg>;
}
function NoticeAction({label,onClick}:{label:string;onClick:()=>void}){
  return <button type="button" className="composer-runtime-notice-action" onClick={onClick}>{label}</button>;
}

/** Present server/runtime evidence, never infer completion or retry a run. */
export function ComposerRuntimeNotices({
  retry,onAbortRetry,branchSummaryPending,onAbortBranchSummary,compactResultText,compactNotice,compactError,
}: NoticesProps) {
  const { t } = useI18n();
  return (
    <>
      {compactError && <Notice tone="error" role="alert">{compactError}</Notice>}
      {retry && <Notice tone="warning" icon={<NoticeIcon kind="retry"/>}
        action={onAbortRetry && <NoticeAction label={t("chat.cancelRetry")} onClick={onAbortRetry}/>}>
        {t("chat.retrying", { attempt: retry.attempt, max: retry.maxAttempts })}
        {retry.errorMessage && <span className="composer-runtime-notice-detail"> — {retry.errorMessage}</span>}
      </Notice>}
      {branchSummaryPending && <Notice tone="neutral" icon={<NoticeIcon kind="branch"/>}
        action={onAbortBranchSummary && <NoticeAction label={t("chat.branchSummaryStop")} onClick={onAbortBranchSummary}/>}>
        {t("chat.branchSummarizing")}
      </Notice>}
      {compactResultText && <Notice tone="success" icon={<NoticeIcon kind="check"/>}>{compactResultText}</Notice>}
      {compactNotice && <Notice tone="neutral" icon={<NoticeIcon kind="info"/>}>{compactNotice}</Notice>}
    </>
  );
}


/** Explain the actual history edit mode beside the composer even when the
 * originating bubble is off-screen or outside the loaded history window. */
export function ComposerHistoryEditNotice({ onCancel }: { onCancel: () => void }) {
  const { t } = useI18n();
  return <div className="composer-history-edit-notice">
    <Notice tone="neutral" icon={<NoticeIcon kind="branch" />}
      action={<NoticeAction label={t("chat.historyEditCancel")} onClick={onCancel} />}>
      <strong>{t("chat.historyEditTitle")}</strong>{" "}{t("chat.historyEditHint")}
    </Notice>
  </div>;
}
