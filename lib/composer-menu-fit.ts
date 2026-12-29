/** Keep a real composer menu inside the visual viewport even when its
 * trigger wraps to a different column. Coordinates are relative to anchor. */
export function fitComposerMenu(
  anchor: { left: number; right: number; top: number; bottom: number },
  viewport: { width: number; height: number; top: number },
  preferredWidth: number,
  alignLeft: boolean,
) {
  const margin = 12;
  const gap = 6;
  const width = Math.max(0, Math.min(preferredWidth, viewport.width - margin * 2));
  const desired = alignLeft ? anchor.left : anchor.right - width;
  const left = Math.max(margin, Math.min(desired, viewport.width - margin - width)) - anchor.left;
  const above = Math.max(0, anchor.top - viewport.top - margin - gap);
  const below = Math.max(0, viewport.top + viewport.height - anchor.bottom - margin - gap);
  const opensAbove = above >= below || above >= 240;
  return { left, width, opensAbove, maxHeight: Math.min(380, opensAbove ? above : below) };
}
