"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useModalDismiss } from "@/hooks/useModalDismiss";
import {
  currentNativeV2Environment,
  nativeV2EnvironmentAllowed,
  queryNativeV2ProbeCapability,
  syntheticV2ProbeScope,
  type NativeV2CapabilityOptions,
  type SyntheticV2ProbeEnvironment,
  type VerifiedSyntheticV2ProbeCapability,
} from "@/lib/team-contract/native-v2-capability";
import { queryNativeV2Receipt, type NativeV2ProbeOptions, type NativeV2ProbeResult } from "@/lib/team-contract/native-v2-probe";
import { SyntheticV2ProbePanelWithContext } from "./SyntheticV2ProbePanel";
import { SyntheticV2SessionProbePanel } from "./SyntheticV2SessionProbePanel";

type Preflight = (options: NativeV2CapabilityOptions) => Promise<VerifiedSyntheticV2ProbeCapability | null>;
type Query = (options: NativeV2ProbeOptions) => Promise<NativeV2ProbeResult>;

/** Shared isolated test seam and real entry. At most one initial read-only
 * capability preflight per eligible mounted environment, never a rehearsal.
 * No positive response, no UI; no fallback, retry, path or real team data. */
export function SyntheticV2DeveloperEntryWithContext({ getEnvironment, preflight, query, sessionPanel }: {
  getEnvironment: () => SyntheticV2ProbeEnvironment;
  preflight: Preflight;
  query: Query;
  sessionPanel?: ReactNode;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const [capability, setCapability] = useState<VerifiedSyntheticV2ProbeCapability | null>(null);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const contextRef = useRef({ getEnvironment, preflight });
  contextRef.current = { getEnvironment, preflight };
  const generation = useRef(0);
  const environmentKey = (() => {
    try {
      const env = getEnvironment();
      return nativeV2EnvironmentAllowed(env) ? env.href : null;
    } catch { return null; }
  })();

  // Preflight is read-only; hide by default on ordinary/unsupported root.
  useEffect(() => {
    const epoch = ++generation.current;
    setCapability(null);
    setOpen(false);
    if (!environmentKey) return;
    const operation = new AbortController();
    void (async () => {
      try {
        const result = await contextRef.current.preflight({ signal: operation.signal });
        if (operation.signal.aborted || generation.current !== epoch) return;
        const env = contextRef.current.getEnvironment();
        if (syntheticV2ProbeScope(result, env)) setCapability(result);
      } catch {
        // Do not expose environment/runner details or attempt another read.
      }
    })();
    return () => operation.abort();
  }, [environmentKey]);

  // Never render a cached capability after the root context has revoked it.
  const scope = (() => {
    try { return environmentKey && syntheticV2ProbeScope(capability, getEnvironment()); }
    catch { return null; }
  })();

  const dialogRef = useModalDismiss<HTMLDialogElement>(() => setOpen(false), Boolean(open && scope));
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !scope || !dialog) return;
    const opener = buttonRef.current;
    // Native HTML dialog provides modal focus containment and inert backdrop.
    if (!dialog.open) dialog.showModal();
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
      if (opener?.isConnected && (document.activeElement === document.body || dialog.contains(document.activeElement))) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open, scope, dialogRef]);

  if (!scope) return null;
  const revoke = () => {
    ++generation.current;
    setCapability(null);
    setOpen(false);
  };
  return <>
    <button type="button" ref={buttonRef} className="agent-teams-timeline-button synthetic-v2-developer-entry"
      data-testid="v2-developer-entry" aria-haspopup="dialog" aria-expanded={open} onClick={() => {
        try {
          if (syntheticV2ProbeScope(capability, contextRef.current.getEnvironment()) === scope) setOpen(true);
        } catch { /* hidden until genuine capability is observed */ }
      }}>{t("teams.syntheticProbe.developerEntry")}</button>
    {open && <dialog ref={dialogRef} className="synthetic-v2-developer-dialog" aria-labelledby={titleId}
      data-testid="v2-developer-dialog" onCancel={event => { event.preventDefault(); setOpen(false); }}>
      <header className="synthetic-v2-developer-header">
        <h2 id={titleId}>{t("teams.syntheticProbe.developerTitle")}</h2>
        <button type="button" ref={closeRef} className="agent-teams-timeline-button"
          data-testid="v2-developer-close" data-autofocus onClick={() => setOpen(false)}>{t("teams.task.close")}</button>
      </header>
      <div className="synthetic-v2-developer-content">
        <SyntheticV2ProbePanelWithContext capability={capability} getEnvironment={getEnvironment}
          preflight={preflight} query={query} onCapabilityLost={revoke} />
        {sessionPanel}
      </div>
    </dialog>}
  </>;
}

/** Invisible on ordinary web, compatible edition, production, unsupported
 * native platforms or any runner without the real preflight gate. The
 * smoke runner's own isolated HTML is not a production app installation. */
export function SyntheticV2DeveloperEntry() {
  const [, refreshEnvironment] = useState(0);
  useEffect(() => {
    const refresh = () => refreshEnvironment(n => n + 1);
    window.addEventListener("popstate", refresh);
    window.addEventListener("hashchange", refresh);
    window.addEventListener("pagehide", refresh);
    return () => {
      window.removeEventListener("popstate", refresh);
      window.removeEventListener("hashchange", refresh);
      window.removeEventListener("pagehide", refresh);
    };
  }, []);
  return <SyntheticV2DeveloperEntryWithContext getEnvironment={currentNativeV2Environment}
    preflight={queryNativeV2ProbeCapability} query={queryNativeV2Receipt} sessionPanel={<SyntheticV2SessionProbePanel />} />;
}
