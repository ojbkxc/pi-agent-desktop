"use client";

import type { MouseEventHandler, Ref } from "react";

/** Shared presentation for section-level actions; the controller still owns
 * menus, disabled states and the exact permitted creation target. */
export function SidebarSectionAction({
  kind, label, className, expanded, disabled, onClick, ref,
}: {
  kind: "menu" | "add";
  label: string;
  className: string;
  expanded?: boolean;
  disabled?: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      ref={ref}
      className={className}
      title={label}
      aria-label={label}
      aria-haspopup={kind === "menu" ? "menu" : undefined}
      aria-expanded={kind === "menu" ? expanded : undefined}
      disabled={disabled}
      onClick={onClick}
      data-no-drag
    >
      {kind === "menu" ? (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.6" />
          <circle cx="12" cy="12" r="1.6" />
          <circle cx="19" cy="12" r="1.6" />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 5v14M5 12h14" />
        </svg>
      )}
    </button>
  );
}
