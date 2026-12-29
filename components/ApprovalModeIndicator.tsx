"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ChatConfirmDialog } from "./ChatConfirmDialog";

/**
 * The composer only reads/writes the existing local command-approval setting.
 * The actual shell-command authorizer stays in lib/tool-approval. No guessed
 * mode, optimistic permission change, or repeated write after uncertain I/O.
 */
export type ApprovalMode = "off" | "dangerous" | "all";
export const APPROVAL_MODE_ORDER: readonly ApprovalMode[] = ["off", "dangerous", "all"];

export function nextApprovalMode(mode: ApprovalMode): ApprovalMode {
  const index = APPROVAL_MODE_ORDER.indexOf(mode);
  if (index < 0) return "off";
  return APPROVAL_MODE_ORDER[(index + 1) % APPROVAL_MODE_ORDER.length];
}

/** Preserve the existing, explicit confirmation flow for the all-commands mode. */
export function approvalNeedsConfirmation(mode: ApprovalMode): boolean {
  return mode === "all";
}

interface ApprovalStatus {
  mode: ApprovalMode;
  modes: readonly ApprovalMode[];
  local: boolean;
}

/** The local flag and all modes must be explicitly supplied by the server.
 * Missing/malformed data never implies write permission or full access. */
export function parseApprovalStatus(value: unknown): ApprovalStatus | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Partial<ApprovalStatus>;
  if (typeof item.local !== "boolean" || !APPROVAL_MODE_ORDER.includes(item.mode as ApprovalMode)
    || !Array.isArray(item.modes) || item.modes.length !== APPROVAL_MODE_ORDER.length
    || !APPROVAL_MODE_ORDER.every(mode => item.modes?.includes(mode))) return null;
  return { mode: item.mode as ApprovalMode, modes: APPROVAL_MODE_ORDER, local: item.local };
}

type IndicatorState =
  | { phase: "loading" | "saving" | "unavailable" | "uncertain" }
  | { phase: "ready"; status: ApprovalStatus };

const APPROVAL_REQUEST_TIMEOUT_MS = 8_000;

/** Pure view for the compact status/action. Failed requests replace the mode
 * button with a real read-only retry; the explanation is available to screen
 * readers and in the tooltip, not a nowrap sentence crowding the toolbar. */
export function ApprovalModeIndicatorView({
  phase = "ready",
  mode,
  label,
  ariaLabel,
  detail,
  disabled = false,
  onClick,
}: {
  phase?: IndicatorState["phase"];
  mode?: ApprovalMode;
  label: string;
  ariaLabel: string;
  detail?: string;
  disabled?: boolean;
  onClick?: () => void;
}) {
  const needsReadback = phase === "unavailable" || phase === "uncertain";
  const busy = phase === "loading" || phase === "saving";
  return (
    <span className="approval-mode-indicator" data-approval-state={phase}>
      <button
        type="button"
        className="native-toolbar-button approval-mode-indicator-button"
        aria-label={ariaLabel}
        title={detail || label}
        aria-busy={busy || undefined}
        disabled={busy || disabled || (phase === "ready" && !mode)}
        data-approval-mode={phase === "ready" ? mode : undefined}
        onClick={onClick}
      >
        {needsReadback && (
          <svg className="approval-mode-retry-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />
          </svg>
        )}
        <span className="approval-mode-indicator-label">{label}</span>
      </button>
      <span role={needsReadback ? "alert" : "status"} aria-live={needsReadback ? undefined : "polite"} className="approval-mode-indicator-live">
        {needsReadback ? detail : label}
      </span>
    </span>
  );
}

export function ApprovalModeIndicator() {
  const { t } = useI18n();
  const [state, setState] = useState<IndicatorState>({ phase: "loading" });
  const [pending, setPending] = useState<ApprovalMode | null>(null);
  // Ref gate covers multiple activations before React commits disabled state.
  // Abort on unmount, but never assume aborting a PUT rolls back the server.
  const activeRequest = useRef<AbortController | null>(null);
  const unverifiedWrite = useRef(false);

  const request = useCallback(async (target?: ApprovalMode) => {
    if (activeRequest.current) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    const writing = target !== undefined;
    if (writing) unverifiedWrite.current = true;
    setState({ phase: writing ? "saving" : "loading" });
    const deadline = setTimeout(() => controller.abort(), APPROVAL_REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch("/api/tool-approval", writing ? {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: target }),
        signal: controller.signal,
      } : { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error("approval request failed");
      const status = parseApprovalStatus(await response.json());
      if (controller.signal.aborted || !status || (writing && (status.mode !== target || !status.local))) {
        throw new Error("approval response not verified");
      }
      if (activeRequest.current !== controller) return;
      unverifiedWrite.current = false;
      setState({ phase: "ready", status });
    } catch {
      if (activeRequest.current !== controller) return;
      // A failed write could have succeeded on the server. Invalidate the
      // mode, then let the user explicitly read it back. The retry never PUTs.
      setState({ phase: unverifiedWrite.current ? "uncertain" : "unavailable" });
    } finally {
      clearTimeout(deadline);
      if (activeRequest.current === controller) activeRequest.current = null;
    }
  }, []);

  useEffect(() => {
    void request();
    return () => {
      const controller = activeRequest.current;
      activeRequest.current = null;
      controller?.abort();
    };
  }, [request]);

  const status = state.phase === "ready" ? state.status : null;
  const handleClick = () => {
    if (activeRequest.current) return;
    if (state.phase === "unavailable" || state.phase === "uncertain") {
      void request();
      return;
    }
    if (!status?.local || pending !== null) return;
    const target = nextApprovalMode(status.mode);
    if (approvalNeedsConfirmation(target)) setPending(target);
    else void request(target);
  };

  const handleConfirm = () => {
    if (pending === null || !status?.local || nextApprovalMode(status.mode) !== pending) return;
    const target = pending;
    setPending(null);
    void request(target);
  };

  const modeLabel = status?.mode === "off"
    ? t("approval.mode.off")
    : status?.mode === "dangerous" ? t("approval.mode.dangerous") : t("approval.mode.all");
  const label = state.phase === "ready" ? modeLabel
    : state.phase === "loading" ? t("approval.checkingStatus")
    : state.phase === "saving" ? t("approval.savingStatus")
    : state.phase === "uncertain" ? t("approval.verifyStatus") : t("approval.retryStatus");
  const detail = state.phase === "unavailable" ? t("approval.statusUnavailable")
    : state.phase === "uncertain" ? t("approval.statusUncertain")
    : status && !status.local ? `${modeLabel} · ${t("approval.localOnly")}` : undefined;
  const ariaLabel = state.phase === "ready" && status?.local
    ? `${t("approval.cycleAria")} · ${modeLabel}`
    : detail ? `${label} · ${detail}` : label;

  return (
    <>
      <ApprovalModeIndicatorView
        phase={state.phase}
        mode={status?.mode}
        label={label}
        ariaLabel={ariaLabel}
        detail={detail}
        disabled={state.phase === "ready" && !status?.local}
        onClick={handleClick}
      />
      {pending !== null && (
        <ChatConfirmDialog
          title={t("approval.mode")}
          body={t("approval.status.all")}
          confirmLabel={t("common.ok")}
          cancelLabel={t("i18n.cancel")}
          danger
          busy={state.phase === "saving"}
          onCancel={() => setPending(null)}
          onConfirm={handleConfirm}
        />
      )}
    </>
  );
}
