import type { KeyboardEvent } from "react";
import { isImeComposing } from "./ime";

function isNavigationRowVisible(row: HTMLElement): boolean {
  return !row.matches(":disabled") && !row.closest("[inert], [aria-hidden=true], [hidden]") && row.getClientRects().length > 0;
}

export function focusSidebarSearchInput(current: HTMLElement): boolean {
  const search = current.closest(".session-sidebar")?.querySelector<HTMLElement>(".sidebar-search-input");
  search?.focus({ preventScroll: true });
  return Boolean(search);
}

export function focusFirstSidebarResult(current: HTMLElement, content: boolean): boolean {
  const sidebar = current.closest(".session-sidebar");
  const selector = content ? "[data-sidebar-search-result], [data-sidebar-search-retry]" : "[data-sidebar-tree-row]";
  const rows = Array.from(sidebar?.querySelectorAll<HTMLElement>(selector) ?? []).filter(isNavigationRowVisible);
  // An empty search enters normal tree navigation. A local search, however,
  // should take ArrowDown directly to a matching visible conversation, never
  // an empty section header (Enter still means explicit message search).
  const localQuery = !content && current instanceof HTMLInputElement && current.value.trim();
  const first = localQuery ? rows.find(row => row.classList.contains("session-item")) : rows[0];
  first?.focus();
  return Boolean(first);
}

export function handleSidebarSearchResultKey(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.defaultPrevented || event.target !== event.currentTarget || isImeComposing(event)) return;
  const current = event.currentTarget;
  const rows = Array.from(current.closest(".sidebar-content-search-results")?.querySelectorAll<HTMLButtonElement>("[data-sidebar-search-result]") ?? []).filter(isNavigationRowVisible);
  const index = rows.indexOf(current);
  if (event.key === "Escape" || (event.key === "ArrowUp" && index === 0)) {
    event.preventDefault();
    current.closest(".session-sidebar")?.querySelector<HTMLElement>(".sidebar-search-input")?.focus();
    return;
  }
  let next: HTMLButtonElement | undefined;
  switch(event.key) {
    case "ArrowDown": next = rows[Math.min(rows.length - 1, index + 1)]; break;
    case "ArrowUp": next = rows[Math.max(0, index - 1)]; break;
    case "Home": next = rows[0]; break;
    case "End": next = rows[rows.length - 1]; break;
    default: return;
  }
  if (next) { event.preventDefault(); next.focus(); }
}

export function focusSidebarTreeRow(current: HTMLElement, offset: number | "first" | "last") {
  const rows = Array.from(
    current.closest(".sidebar-project-tree")?.querySelectorAll<HTMLElement>("[data-sidebar-tree-row]") ?? [],
  ).filter(isNavigationRowVisible);
  if (rows.length === 0) return;
  const index = rows.indexOf(current);
  if (offset === -1 && index === 0) {
    const search = current.closest(".session-sidebar")?.querySelector<HTMLElement>(".sidebar-search-input");
    if (search) { search.focus(); return; }
  }
  const next = offset === "first" || index < 0
    ? rows[0]
    : offset === "last"
      ? rows[rows.length - 1]
      : rows[Math.max(0, Math.min(rows.length - 1, index + offset))];
  next.focus();
}

export function handleSidebarTreeKeyDown(
  event: KeyboardEvent<HTMLElement>,
  handlers: {
    activate?: () => void;
    expand?: () => void;
    collapse?: () => void;
    rename?: () => void;
    requestDelete?: () => void;
  },
) {
  if (event.defaultPrevented || event.target !== event.currentTarget || isImeComposing(event)) return;
  const current = event.currentTarget;
  switch (event.key) {
    case "Escape": {
      // A tree row reached through local title/project search is still part
      // of that search. Return to its query before the global stop shortcut
      // or mobile drawer can interpret Escape as something else.
      const search = current.closest(".session-sidebar")?.querySelector<HTMLInputElement>(".sidebar-search-input");
      if (!search?.value.trim()) break;
      event.preventDefault();
      event.stopPropagation();
      search.focus({ preventScroll: true });
      break;
    }
    case "ArrowDown":
      event.preventDefault();
      focusSidebarTreeRow(current, 1);
      break;
    case "ArrowUp":
      event.preventDefault();
      focusSidebarTreeRow(current, -1);
      break;
    case "Home":
      event.preventDefault();
      focusSidebarTreeRow(current, "first");
      break;
    case "End":
      event.preventDefault();
      focusSidebarTreeRow(current, "last");
      break;
    case "ArrowRight":
      event.preventDefault();
      handlers.expand?.();
      break;
    case "ArrowLeft":
      event.preventDefault();
      handlers.collapse?.();
      break;
    case "Enter":
    case " ":
      event.preventDefault();
      handlers.activate?.();
      break;
    case "F2":
      event.preventDefault();
      handlers.rename?.();
      break;
    case "Delete":
      event.preventDefault();
      handlers.requestDelete?.();
      break;
  }
}
