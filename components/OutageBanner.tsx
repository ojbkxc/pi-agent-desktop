"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { OutageSnapshot } from "@/lib/outage/types";
import { decodeOutageObservation, OutageWaitActions } from "./OutageWaitActions";

const POLL_MS = 5000;

/** The waiting banner is evidence, not a success toast. Read only while the
 * conversation is visible and never render another session's old snapshot. */
export function OutageBanner({ sessionId, visibleInConversation = true, onReturnFocus }: { sessionId: string | null; visibleInConversation?: boolean; onReturnFocus?: () => void }) {
  const { t } = useI18n();
  const visit = useMemo(() => ({ sessionId }), [sessionId]);
  const [tick, setTick] = useState(0);
  const generation = useMemo(() => ({ visit, visibleInConversation, tick }), [visit, visibleInConversation, tick]);
  const current = useRef(generation);
  current.current = generation;
  const [view, setView] = useState<{ visit: typeof visit; generation: typeof generation; record: OutageSnapshot | null; local: boolean | null; fresh: boolean } | null>(null);
  const bannerRef = useRef<HTMLDivElement>(null);
  const focusReturn = useRef<typeof visit | null>(null);
  const record = view?.visit === visit ? view.record : null;
  const fresh = Boolean(view?.generation === generation && view.fresh && visibleInConversation);
  useLayoutEffect(() => {
    if (!record && focusReturn.current === visit && visibleInConversation && document.activeElement === document.body) onReturnFocus?.();
    if (!record) focusReturn.current = null;
  }, [record, visit, visibleInConversation, onReturnFocus]);

  useEffect(() => {
    if (!sessionId || !visibleInConversation) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | null = null;
    const active = () => !stopped && current.current === generation;
    const clear = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
    const stale = () => {
      if (active()) setView(previous => previous?.visit === visit ? { ...previous, fresh: false } : null);
    };
    const load = async () => {
      if (!active() || request || document.visibilityState !== "visible") return;
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetch("/api/outage", { cache: "no-store", signal: controller.signal });
        const data = response.ok ? decodeOutageObservation(await response.json()) : null;
        if (!active() || controller.signal.aborted) return;
        if (!data) { stale(); return; }
        const next = data.records.find(entry => entry.sessionId === sessionId) ?? null;
        // Only restore focus after a verified same-session disappearance while
        // a keyboard-focused action is removed, not on pointer/touch or navigation.
        if (!next && bannerRef.current?.contains(document.activeElement) && document.activeElement?.matches(":focus-visible")) focusReturn.current = visit;
        setView({ visit, generation, record: next, local: data.local, fresh: true });
      } catch { if (request === controller) stale(); }
      finally {
        clearTimeout(timeout);
        if (request === controller) {
          request = null;
          if (active() && document.visibilityState === "visible") { clear(); timer = setTimeout(() => void load(), POLL_MS); }
        }
      }
    };
    const onVisibility = () => {
      clear();
      if (document.visibilityState === "visible") void load();
      else { stale(); request?.abort(); request = null; }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void load();
    return () => { stopped = true; clear(); request?.abort(); document.removeEventListener("visibilitychange", onVisibility); };
  }, [sessionId, visit, generation, visibleInConversation, tick]);
  if (!record) return null;
  return (
    <div ref={bannerRef} className="outage-banner" role="status" data-testid="conversation-outage-banner">
      <span className="outage-banner-text">
        {t(record.kind === "quota" ? "outage.bannerQuota" : "outage.banner", { attempt: record.attempts, max: record.maxAttempts })}
      </span>
      <OutageWaitActions record={record} local={view?.local ?? null} fresh={fresh} onRefresh={() => setTick(value => value + 1)} />
    </div>
  );
}
