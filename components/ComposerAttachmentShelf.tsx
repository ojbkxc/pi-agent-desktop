"use client";

import { useId, useLayoutEffect, useRef } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isImeComposing } from "@/lib/ime";
import { formatAttachmentSize, type ChatTextAttachment } from "@/lib/chat-attachments";
import { ImagePreview } from "./ImagePreview";

interface Props {
  /** Presentation receives preview URLs only, never the image's encoded payload. */
  images: readonly { previewUrl: string }[];
  files: readonly ChatTextAttachment[];
  previewFileId: string | null;
  imageNotice: string | null;
  pasteNotice: string | null;
  onRemoveImage: (index: number, keyboard: boolean) => void;
  onToggleFilePreview: (id: string) => void;
  onRestoreFile: (file: ChatTextAttachment) => void;
  onRemoveFile: (id: string, keyboard: boolean) => void;
  onDismissImageNotice: () => void;
  onDismissPasteNotice: () => void;
}

/** Scroll only the named local container, never the chat or page. */
function revealIn(container: HTMLElement | null, item: HTMLElement, alignStart = false) {
  if (!container || !container.contains(item)) return;
  const top = container.getBoundingClientRect().top + container.clientTop;
  const bottom = top + container.clientHeight;
  const rect = item.getBoundingClientRect();
  const delta = alignStart || rect.top < top ? rect.top - top : rect.bottom > bottom ? rect.bottom - bottom : 0;
  if (delta !== 0) container.scrollTo({ top: container.scrollTop + delta, behavior: "instant" });
}

/** Pure view of the current draft's attachments. Draft scope, byte limits,
 * object URL ownership, focus restoration and paste handling stay in ChatInput. */
export function ComposerAttachmentShelf({
  images, files, previewFileId, imageNotice, pasteNotice, onRemoveImage,
  onToggleFilePreview, onRestoreFile, onRemoveFile, onDismissImageNotice, onDismissPasteNotice,
}: Props) {
  const { t } = useI18n();
  const previewId = useId();
  const previewRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLPreElement>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const intent = useRef<{ id: string; open: boolean; keyboard: boolean } | null>(null);
  const toggle = (id: string, keyboard: boolean) => {
    intent.current = { id, open: previewFileId !== id, keyboard };
    onToggleFilePreview(id);
  };
  useLayoutEffect(() => {
    const requested = intent.current;
    intent.current = null;
    if (!requested) return;
    if (requested.open && previewFileId === requested.id && previewRef.current) {
      const preview = previewRef.current;
      revealIn(preview.closest<HTMLElement>(".composer-support-rail"), preview, true);
      if (requested.keyboard) bodyRef.current?.focus({ preventScroll: true });
    } else if (!requested.open && previewFileId === null) {
      const trigger = triggers.current.get(requested.id);
      if (!trigger?.isConnected) return;
      revealIn(trigger.closest<HTMLElement>(".composer-file-chips"), trigger);
      revealIn(trigger.closest<HTMLElement>(".composer-support-rail"), trigger);
      trigger.focus({ preventScroll: true });
    }
  }, [previewFileId]);
  return (
    <>
      {images.length > 0 && (
        <div className="composer-image-chips">
          {images.map((img, i) => (
            <div key={i} className="composer-image-chip">
              <ImagePreview key={img.previewUrl} src={img.previewUrl} alt={t("chat.imageAttachmentNumber", { number: i + 1 })}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={img.previewUrl} alt="" className="composer-attachment-thumbnail" />
              </ImagePreview>
              <button type="button" className="composer-image-remove"
                aria-label={t("chat.removeAttachment", { name: t("chat.imageAttachmentNumber", { number: i + 1 }) })}
                onClick={(event) => onRemoveImage(i, event.detail === 0)}>
                <svg width="12" height="12" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                  <path d="m1 1 6 6M7 1 1 7" />
                </svg>
              </button>
            </div>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="composer-file-chips">
          {files.map(file => (
            <span key={file.id} className="composer-file-chip" title={`${file.name} · ${formatAttachmentSize(file.size)}`}>
              <button type="button" className="composer-file-chip-name composer-file-action"
                ref={node => { if (node) triggers.current.set(file.id, node); else triggers.current.delete(file.id); }}
                onClick={event => toggle(file.id, event.detail === 0)} aria-expanded={previewFileId === file.id}
                aria-controls={previewFileId === file.id ? previewId : undefined}>
                {file.name}
              </button>
              <span className="composer-file-chip-size">{formatAttachmentSize(file.size)}</span>
              <button type="button" className="composer-file-action" onClick={() => onRestoreFile(file)}>
                {t("chat.attachmentAsText")}
              </button>
              <button type="button" className="composer-file-chip-remove"
                onClick={event => onRemoveFile(file.id, event.detail === 0)}
                aria-label={t("chat.removeAttachment", { name: file.name })}>
                <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                  <path d="m1 1 6 6M7 1 1 7" />
                </svg>
              </button>
            </span>
          ))}
        </div>
      )}
      {files.filter(file => file.id === previewFileId).map(file => (
        <div key={file.id} id={previewId} ref={previewRef} className="composer-file-inspector" onKeyDown={event => {
          if (event.key !== "Escape" || isImeComposing(event)) return;
          event.preventDefault();
          event.stopPropagation();
          toggle(file.id, true);
        }}>
          <div className="composer-file-inspector-heading">
            <span id={`${previewId}-name`} title={file.name}>{file.name}</span>
            <button type="button" className="composer-file-action composer-file-preview-close" aria-label={t("i18n.close")} onClick={event => toggle(file.id, event.detail === 0)}>{t("i18n.close")}</button>
          </div>
          <pre ref={bodyRef} className="message-attached-file-body composer-file-preview" role="region" aria-labelledby={`${previewId}-name`} tabIndex={0}>{file.text}</pre>
        </div>
      ))}
      {imageNotice && (
        <div className="composer-paste-notice composer-image-notice" role="status">
          <span>{imageNotice}</span>
          <button type="button" className="composer-file-action" onClick={onDismissImageNotice} aria-label={t("i18n.close")}>×</button>
        </div>
      )}
      {pasteNotice && (
        <div className="composer-paste-notice" role="status">
          <span>{pasteNotice}</span>
          <button type="button" className="composer-file-action" onClick={onDismissPasteNotice} aria-label={t("i18n.close")}>×</button>
        </div>
      )}
    </>
  );
}
