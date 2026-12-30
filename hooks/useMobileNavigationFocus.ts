"use client";

import { useCallback, useRef, type Ref } from "react";
import { useModalDismiss } from "./useModalDismiss";

const TEXT_ENTRY = "textarea, input, select, [contenteditable]:not([contenteditable='false']), .xterm";

/** The existing navigation becomes a modal only when physically covering
 * the mobile conversation. Keep the controller's resizer ref on that same
 * mounted drawer. The right workspace overlay has precedence. */
export function useMobileNavigationFocus(
  sidebarRef: Ref<HTMLDivElement>,
  overlay: boolean,
  sidebarOpen: boolean,
  isMobile: boolean,
  rightPanelOverlay: boolean,
  onClose: () => void,
) {
  const current = useRef({ sidebarOpen, isMobile, rightPanelOverlay });
  current.current = { sidebarOpen, isMobile, rightPanelOverlay };
  const modalRef = useModalDismiss<HTMLDivElement>(onClose, overlay, {
    returnFocusTarget: (opener) => {
      // Resizing to a regular desktop sidebar or opening the tools overlay
      // is not dismissal. Do not pull focus away from that active surface.
      if ((current.current.sidebarOpen && !current.current.isMobile) || current.current.rightPanelOverlay) return null;
      if (opener?.isConnected && opener !== document.body && !opener.closest("[inert]")
        && !opener.closest(TEXT_ENTRY)) return opener;
      // Show sidebar is recreated on close. Prefer that real affordance,
      // not an old hidden drawer control or the phone's text keyboard.
      return document.querySelector<HTMLElement>(".conversation-header-navigation:not([disabled])");
    },
  });
  return useCallback((node: HTMLDivElement | null) => {
    modalRef.current = node;
    if (typeof sidebarRef === "function") {
      const cleanup = sidebarRef(node);
      if (typeof cleanup === "function") return () => { modalRef.current = null; cleanup(); };
    } else if (sidebarRef) {
      sidebarRef.current = node;
    }
  }, [modalRef, sidebarRef]);
}
