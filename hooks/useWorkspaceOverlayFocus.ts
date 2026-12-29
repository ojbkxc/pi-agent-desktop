"use client";

import { useRef } from "react";
import { useModalDismiss } from "./useModalDismiss";

const EDITING = "textarea, input, select, [contenteditable]:not([contenteditable='false']), .xterm";

/** The workspace is a non-modal split on a large screen; below the split
 * threshold (or expanded to full width) it covers the conversation. Use the
 * existing modal stack only while it actually covers the underlying UI. */
export function useWorkspaceOverlayFocus(
  onClose: () => void,
  overlay: boolean,
  panelOpen: boolean,
  mobile: boolean,
) {
  const stateRef = useRef({ panelOpen, mobile });
  stateRef.current = { panelOpen, mobile };
  return useModalDismiss<HTMLDivElement>(onClose, overlay, {
    contentOwnsEscape: (target) => Boolean(target?.closest(EDITING)),
    returnFocusTarget: (opener) => {
      // Full width -> split is not a close. Preserve the active viewer.
      if (stateRef.current.panelOpen) return null;
      if (opener?.isConnected && opener !== document.body && !opener.closest("[inert]")
        && (!stateRef.current.mobile || !opener.closest(EDITING))) return opener;
      // A mobile drawer may have closed the sidebar which held its opener,
      // or opened from a text input. Prefer a non-editable workspace toggle;
      // do not open the on-screen keyboard just because the viewer closed.
      return document.querySelector<HTMLElement>(
        stateRef.current.mobile ? ".right-panel-toggle-button" : ".main-file-toggle",
      );
    },
  });
}
