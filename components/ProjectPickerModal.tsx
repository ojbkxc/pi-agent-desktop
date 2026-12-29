"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useModalDismiss } from "@/hooks/useModalDismiss";

/**
 * Shared project selection dialog for continue, add and new session.
 *
 * 两个入口过去只有「点遮罩」一条退出路径：Esc 无效、没有关闭按钮、初始焦点
 * 留在打开它的触发项上，Tab 会在被遮罩的背景控件里走——纯键盘用户只能一路
 * Tab 到项目列表并选中一个项目（从而改变当前项目）才能脱身（a11y P0）。
 * 共享 hook 负责 Esc、Tab 圈禁与焦点归还；底部补一个「取消」并让初始焦点落在
 * 它上面，避免回车即选中第一个项目。
 */
export function ProjectPickerModal({ label, onClose, children, contentKey }: {
  label: string;
  /** A deliberate replacement (e.g. start → add) may remove focused content. */
  contentKey?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const panelRef = useModalDismiss<HTMLDivElement>(onClose);
  const previousContent = useRef(contentKey);
  useLayoutEffect(() => {
    if (previousContent.current !== contentKey) {
      previousContent.current = contentKey;
      panelRef.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus({ preventScroll: true });
    }
  }, [contentKey, panelRef]);
  return createPortal(
    <div
      className="project-picker-modal-overlay"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        className="project-picker-modal-shell"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        style={{ outline: "none", position: "relative" }}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
        <div style={{ display: "flex", justifyContent: "flex-end", padding: "8px 12px", borderTop: "var(--hairline) solid var(--border)" }}>
          <button type="button" data-autofocus className="project-trust-button" onClick={onClose}>
            {t("i18n.cancel")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
