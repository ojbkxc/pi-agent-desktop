"use client";

import { useEffect, useRef, type RefObject } from "react";
import { isImeComposing } from "@/lib/ime";

/** Reveal the real focused option only within its owning menu. Using
 * scrollIntoView on the option would also scroll the conversation/composer
 * ancestors when a mobile keyboard or split constrains the popover. */
function focusMenuItem(item: HTMLButtonElement | undefined | null, panel: HTMLElement) {
  if (!item || !panel.contains(item)) return;
  item.focus({ preventScroll: true });
  for (let ancestor = item.parentElement; ancestor && panel.contains(ancestor); ancestor = ancestor.parentElement) {
    const overflow = getComputedStyle(ancestor).overflowY;
    if (ancestor.scrollHeight > ancestor.clientHeight && /^(auto|scroll|overlay)$/.test(overflow)) {
      const row = item.getBoundingClientRect();
      const top = ancestor.getBoundingClientRect().top + ancestor.clientTop;
      const bottom = top + ancestor.clientHeight;
      const delta = row.top < top ? row.top - top : row.bottom > bottom ? row.bottom - bottom : 0;
      if (delta !== 0) ancestor.scrollTo({ top: ancestor.scrollTop + delta, behavior: "instant" });
    }
    if (ancestor === panel) break;
  }
}

/** Keyboard behavior shared by action menus and simple option lists. */
export function useMenuNavigation(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
) {
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    const panel = container?.querySelector<HTMLElement>('[role="menu"], [role="listbox"]') ?? container;
    if (!panel) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const items = () => Array.from(panel.querySelectorAll<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled), button[role="menuitemcheckbox"]:not(:disabled), button[role="menuitemradio"]:not(:disabled), button[role="option"]:not(:disabled)',
    ));
    const buttons = items();
    const selected = buttons.find((button) => button.getAttribute("aria-selected") === "true" || button.getAttribute("aria-checked") === "true");
    focusMenuItem(selected ?? buttons[0], panel);
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
      if (keys.includes(event.key)) {
        event.preventDefault();
        const rows = items();
        const index = rows.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
          : index < 0 ? (event.key === "ArrowUp" ? rows.length - 1 : 0)
          : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
        focusMenuItem(rows[next], panel);
      } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        // A row can carry a "save as default" star beside it. It is not one of the rows, so
        // Right reaches it and Left comes back; Enter then saves, as a click would.
        const active = document.activeElement;
        if (!(active instanceof HTMLElement)) return;
        const row = active.parentElement;
        if (event.key === "ArrowRight" && active.matches('[role="option"]')) {
          const star = row?.querySelector<HTMLButtonElement>("button.app-default-star:not(:disabled)");
          if (star) {
            event.preventDefault();
            focusMenuItem(star, panel);
          }
        } else if (event.key === "ArrowLeft" && active.matches("button.app-default-star")) {
          event.preventDefault();
          focusMenuItem(row?.querySelector<HTMLButtonElement>('[role="option"]'), panel);
        }
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      } else if (event.key === "Tab") {
        // Let the browser move focus before removing the menu.
        window.setTimeout(() => closeRef.current(), 0);
      }
    };
    panel.addEventListener("keydown", onKeyDown);
    return () => {
      panel.removeEventListener("keydown", onKeyDown);
      if (trigger?.isConnected && (panel.contains(document.activeElement) || document.activeElement === document.body)) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open, containerRef]);
}
