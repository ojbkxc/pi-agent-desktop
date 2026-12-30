"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isImeComposing } from "@/lib/ime";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { normalizeSessionName, SESSION_NAME_MAX_LENGTH } from "@/lib/session-names";
import type { SessionInfo } from "@/lib/types";

interface Props {
  session?: Pick<SessionInfo, "id" | "name" | "firstMessage"> | null;
  compact?: boolean;
  /** Real conversation workspace scope supplied by ChatWindow, not inferred
   * from the session name or a requested (but not yet created) team. */
  scope?: "chat" | "project";
  onRenamed?: (id: string, name: string) => void;
  /** Real narrow conversation navigation is portaled here only when needed. */
  outlineSlotRef?: Ref<HTMLDivElement>;
  findSlotRef?: Ref<HTMLDivElement>;
}

/** The conversation identity belongs to the reading column, beside the
 * existing goal/team/outage strips. A new session has no persisted title.
 * Editor state is scoped to the exact session identity. */
export function SessionTitleStrip({ session, ...props }: Props) {
  if (!session?.id) return null;
  return <SessionTitleEditor key={session.id} session={session} {...props} />;
}

function SessionTitleEditor({ session, compact = false, scope, onRenamed, outlineSlotRef, findSlotRef }: Omit<Props, "session"> & {
  session: NonNullable<Props["session"]>;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const editingRef = useRef(false);
  const inFlightRef = useRef(false);
  const failedRef = useRef(false);
  const restoreFocusRef = useRef(false);
  const draftRef = useRef("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useLayoutEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [editing]);

  // Same title fallback as history/sidebar; never expose a raw session id.
  const rawFirstMessage = session.firstMessage ?? "";
  const displayFirstMessage = skillExpansionToCommand(rawFirstMessage) ?? rawFirstMessage;
  const storedName = session.name ?? "";
  const title = storedName.trim() || displayFirstMessage.trim();
  const displayTitle = title || t("chat.untitledSession");
  const scopeLabel = scope ? t(scope === "chat" ? "welcome.modeChat" : "welcome.modeProject") : t("chat.sessionTitle.label");

  const startEdit = useCallback(() => {
    if (!onRenamed || inFlightRef.current || editingRef.current) return;
    // The displayed fallback is the edit seed; opening/cancel never writes it.
    draftRef.current = title;
    setDraft(title);
    editingRef.current = true;
    failedRef.current = false;
    setError(null);
    setEditing(true);
  }, [onRenamed, title]);

  const closeEditor = useCallback((restoreFocus: boolean) => {
    // Close synchronously before the input can emit a removal/blur event.
    editingRef.current = false;
    restoreFocusRef.current = restoreFocus;
    setEditing(false);
    setError(null);
  }, []);

  const cancelEdit = useCallback(() => {
    if (!inFlightRef.current) closeEditor(true);
  }, [closeEditor]);

  const commit = useCallback(async (restoreFocus: boolean) => {
    if (!onRenamed || !editingRef.current || inFlightRef.current) return;
    const next = draftRef.current.trim();
    if (next === storedName.trim()) {
      closeEditor(restoreFocus);
      return;
    }
    if (!storedName.trim() && next === title.trim()) {
      closeEditor(restoreFocus);
      return;
    }
    // Guard the original synchronous edit intent, not a potentially stale
    // render's saving state. Enter + blur + Save may otherwise send twice.
    const normalized = normalizeSessionName(next);
    inFlightRef.current = true;
    failedRef.current = false;
    setSaving(true);
    setError(null);
    const mayReturnFocus = () => restoreFocus &&
      (document.activeElement === document.body || Boolean(editorRef.current?.contains(document.activeElement)));
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: normalized }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      // Reflect the actual original id in the catalog even if the user has
      // navigated elsewhere. Its new editor cannot inherit this old state.
      onRenamed(session.id, normalized);
      if (mountedRef.current) closeEditor(mayReturnFocus());
    } catch (e) {
      failedRef.current = true;
      if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [closeEditor, onRenamed, session.id, storedName, title]);

  return (
    <section
      data-testid="session-title-strip"
      className="conversation-identity-strip"
      data-compact={compact || undefined}
      data-scope={scope}
      aria-label={scopeLabel}
    >
      <div className="conversation-identity-meta">
        <span className="conversation-identity-scope">{scopeLabel}</span>
        {(outlineSlotRef || findSlotRef) && <div className="conversation-identity-tools">
          {outlineSlotRef && <div className="conversation-outline-slot" ref={outlineSlotRef} />}
          {findSlotRef && <div className="conversation-find-slot" ref={findSlotRef} />}
        </div>}
      </div>
      {editing ? (
        <div
          ref={editorRef}
          className="conversation-identity-editor"
          aria-busy={saving}
          onBlur={event => {
            // Tab between input, Save and Cancel must not commit. A failure
            // is retained for an explicit retry, never another blur retry.
            if (!event.currentTarget.contains(event.relatedTarget) && !failedRef.current) void commit(false);
          }}
          onKeyDown={event => {
            if (event.key !== "Escape" || isImeComposing(event)) return;
            event.preventDefault();
            event.stopPropagation();
            cancelEdit();
          }}
        >
          <input
            ref={inputRef}
            data-testid="session-title-input"
            value={draft}
            maxLength={SESSION_NAME_MAX_LENGTH}
            onChange={event => {
              draftRef.current = event.currentTarget.value;
              setDraft(event.currentTarget.value);
            }}
            onKeyDown={event => {
              if (event.key !== "Enter" || isImeComposing(event)) return;
              event.preventDefault();
              event.stopPropagation();
              void commit(true);
            }}
            placeholder={t("chat.sessionTitle.renamePlaceholder")}
            aria-label={t("chat.sessionTitle.rename")}
            aria-invalid={Boolean(error)}
            readOnly={saving}
            className="conversation-identity-input"
          />
          <div className="conversation-identity-editor-actions">
            <button type="button" data-testid="session-title-save"
              className="conversation-identity-save" aria-disabled={saving}
              onClick={() => void commit(true)}>
              {saving ? t("chat.sessionTitle.saving") : t("i18n.save")}
            </button>
            <button type="button" data-testid="session-title-cancel"
              className="conversation-identity-cancel" aria-disabled={saving}
              onClick={cancelEdit}>
              {t("i18n.cancel")}
            </button>
          </div>
          {error && <p role="alert" className="conversation-identity-error" title={error}>{t("chat.sessionTitle.renameFailed")}</p>}
        </div>
      ) : onRenamed ? (
        <button type="button" ref={triggerRef} data-testid="session-title-rename"
          className="conversation-identity-rename"
          title={displayTitle}
          aria-label={t("chat.sessionTitle.renameNamed", { name: displayTitle })}
          onClick={startEdit}>
          <span className="conversation-identity-title">{displayTitle}</span>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 20h9M16 4l4 4L9 19l-5 1 1-5L16 4z" />
          </svg>
        </button>
      ) : (
        <h2 className="conversation-identity-title" title={displayTitle}>{displayTitle}</h2>
      )}
    </section>
  );
}
