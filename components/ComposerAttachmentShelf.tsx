"use client";

import { useI18n } from "@/hooks/useI18n";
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

/** Pure view of the current draft's attachments. Draft scope, byte limits,
 * object URL ownership, focus restoration and paste handling stay in ChatInput. */
export function ComposerAttachmentShelf({
  images, files, previewFileId, imageNotice, pasteNotice, onRemoveImage,
  onToggleFilePreview, onRestoreFile, onRemoveFile, onDismissImageNotice, onDismissPasteNotice,
}: Props) {
  const { t } = useI18n();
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
                onClick={() => onToggleFilePreview(file.id)} aria-expanded={previewFileId === file.id}>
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
        <pre key={file.id} className="message-attached-file-body composer-file-preview" aria-label={file.name}>{file.text}</pre>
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
