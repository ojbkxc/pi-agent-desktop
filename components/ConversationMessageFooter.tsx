"use client";

import type { ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";

/** Presentational message row only. The caller owns message identity, history
 * permissions, copy payload and outcomes; this component cannot fork/send. */
export function ConversationMessageFooter({ role, timestamp, feedback, children }: {
  role: "user" | "assistant";
  timestamp?: string | null;
  feedback?: boolean;
  children?: ReactNode;
}) {
  return (
    <div
      className={`conversation-message-footer message-${role}-footer`}
      data-feedback={feedback ? "true" : undefined}
    >
      {children}
      {timestamp && <span className="message-meta">{timestamp}</span>}
    </div>
  );
}

export function MessageCopyButton({ className, onCopy, copied, failed }: {
  className?: string;
  onCopy: () => void;
  copied: boolean;
  failed: boolean;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onCopy}
      title={t("i18n.copyMessage")}
      className={`conversation-message-copy${className ? ` ${className}` : ""}`}
      data-copy-state={failed ? "failed" : copied ? "copied" : "idle"}
      aria-live="polite"
    >
      {copied ? (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      )}
      {failed ? t("i18n.copyFailed") : copied ? t("i18n.copied") : t("i18n.copy")}
    </button>
  );
}
