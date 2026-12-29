"use client";

import { useId, useLayoutEffect, useState, type ReactNode } from "react";
import { useProcessThinking } from "@/hooks/useProcessThinking";
import { formatToolSummary, type ToolSummarySegment } from "@/lib/tool-groups";
import { formatTurnDuration } from "@/lib/turn-duration";
import type { ToolReceiptEvidence } from "@/lib/tool-step-groups";

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Shows or hides the thinking rows of every turn's working steps. */
function ProcessThinkingToggle({ t }: { t: Translate }) {
  const { show, setShow } = useProcessThinking();
  return (
    <button
      type="button"
      className="process-thinking-toggle"
      aria-pressed={show}
      title={t("chat.processThinkingHint")}
      onClick={() => setShow(!show)}
    >
      {show ? t("chat.hideProcessThinking") : t("chat.showProcessThinking")}
    </button>
  );
}

/** A compact activity summary, with adverse receipts visible even when folded. */
export function ProcessDetailsGroup({
  messageCount,
  toolCallCount,
  toolSegments,
  evidence,
  durationMs,
  defaultExpanded = false,
  reveal = false,
  children,
  t,
}: {
  messageCount: number;
  toolCallCount: number;
  toolSegments?: readonly ToolSummarySegment[];
  evidence: ToolReceiptEvidence;
  durationMs?: number;
  defaultExpanded?: boolean;
  reveal?: boolean;
  children: ReactNode;
  t: Translate;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const contentId = useId();
  useLayoutEffect(() => {
    if (reveal) setExpanded(true);
  }, [reveal]);
  const open = expanded || reveal;

  const toolSummary = formatToolSummary(toolSegments ?? [], t);
  const parts = toolSummary
    ? [toolSummary]
    : [t("chat.processDetails"), `${messageCount} ${t(messageCount === 1 ? "chat.message" : "chat.messages")}`];
  if (!toolSummary && toolCallCount > 0) parts.push(`${toolCallCount} ${t(toolCallCount === 1 ? "chat.toolCall" : "chat.toolCalls")}`);
  if (durationMs !== undefined) parts.push(t("chat.turnDuration", { time: formatTurnDuration(durationMs) }));
  const failedLabel = evidence.failed > 0 ? t("chat.activityFailedTools", { count: evidence.failed }) : null;
  const unconfirmedLabel = evidence.unconfirmed > 0 ? t("chat.activityUnconfirmedTools", { count: evidence.unconfirmed }) : null;
  // Preserve the group identity and include the actual evidence in the accessible name.
  const triggerLabel = [toolSummary ? t("chat.processDetails") : null, ...parts, failedLabel, unconfirmedLabel]
    .filter(Boolean).join(" · ");

  return (
    <div className="process-details independent-conversation-activity" style={{ marginBottom: 14 }}>
      <div className="process-details-header">
        <button
          className={`process-details-trigger independent-activity-trigger${failedLabel || unconfirmedLabel ? " has-evidence" : ""}`}
          type="button"
          aria-expanded={open}
          aria-controls={open ? contentId : undefined}
          aria-label={triggerLabel}
          onClick={() => setExpanded((v) => !v)}
          title={open ? t("chat.collapseProcess") : t("chat.expandProcess")}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="independent-activity-chevron" aria-hidden="true">
            <polyline points="4 2.5 7.5 6 4 9.5" />
          </svg>
          <span className="independent-activity-summary">{parts.join(" · ")}</span>
          {(failedLabel || unconfirmedLabel) && (
            <span className="independent-activity-evidence">
              {failedLabel && <span className="independent-activity-failed">{failedLabel}</span>}
              {unconfirmedLabel && <span className="independent-activity-unconfirmed">{unconfirmedLabel}</span>}
            </span>
          )}
        </button>
        {open && <ProcessThinkingToggle t={t} />}
      </div>
      {open && (
        <div className="process-details-content independent-activity-content" id={contentId}>
          {children}
        </div>
      )}
    </div>
  );
}
