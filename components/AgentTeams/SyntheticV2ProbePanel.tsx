"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  queryNativeV2Receipt,
  selectNativeV2ReceiptView,
  type NativeV2ProbeOptions,
  type NativeV2ProbeResult,
} from "@/lib/team-contract/native-v2-probe";
import { SyntheticV2ReplayEvidence } from "./SyntheticV2ReplayEvidence";

import {
  currentNativeV2Environment,
  queryNativeV2ProbeCapability,
  syntheticV2ProbeScope,
  type SyntheticV2ProbeEnvironment,
  type NativeV2CapabilityOptions,
  type VerifiedSyntheticV2ProbeCapability,
} from "@/lib/team-contract/native-v2-capability";
export { syntheticV2ProbeScope } from "@/lib/team-contract/native-v2-capability";

type Probe = (options: NativeV2ProbeOptions) => Promise<NativeV2ProbeResult>;
type Preflight = (options: NativeV2CapabilityOptions) => Promise<VerifiedSyntheticV2ProbeCapability | null>;
type Phase = "idle" | "checking" | "finished" | "cancelled" | "unavailable" | "spent";

// Bounded, process-local single-use ledger. A remounted disclosure or a second
// panel with the same capability cannot start another attempt after timeout,
// cancellation, or even confirmed completion. Native host independently
// enforces its own in-flight/opt-in gates.
const MAX_SPENT_CAPABILITIES = 128;
const spentScopes = new Set<string>();
function alreadySpent(scope: string): boolean {
  return spentScopes.has(scope) || spentScopes.size >= MAX_SPENT_CAPABILITIES;
}

function AuthorizedProbePanel({ scope, readCurrentScope, matchesScope, preflight, query, onCapabilityLost }: {
  scope: string; readCurrentScope: () => string | null; matchesScope: (candidate: unknown) => boolean;
  preflight: Preflight; query: Probe; onCapabilityLost?: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const statusRef = useRef<HTMLParagraphElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const controller = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const [phase, setPhase] = useState<Phase>(() => alreadySpent(scope) ? "spent" : "idle");
  const [revoked, setRevoked] = useState(false);
  const [result, setResult] = useState<NativeV2ProbeResult | null>(null);

  useEffect(() => () => {
    ++generation.current;
    controller.current?.abort();
    controller.current = null;
  }, []);

  const finishFocus = () => {
    // Don't steal focus from another part of the workbench.
    if (document.activeElement === cancelRef.current) {
      statusRef.current?.focus({ preventScroll: true });
    }
  };
  const cancel = () => {
    if (!controller.current) return;
    finishFocus();
    ++generation.current;
    controller.current.abort();
    controller.current = null;
    setPhase("cancelled");
    setResult(null);
  };
  const run = async () => {
    if (readCurrentScope() !== scope || controller.current || phase !== "idle") return;
    if (alreadySpent(scope)) { setPhase("spent"); return; }
    // Reserve synchronously before React state commits. No double clicks,
    // keyboard autorepeat or second instance may invoke this scope twice.
    spentScopes.add(scope);
    const operation = new AbortController();
    controller.current = operation;
    const epoch = ++generation.current;
    setResult(null);
    setPhase("checking");
    const current = () => !operation.signal.aborted && epoch === generation.current && readCurrentScope() === scope;
    const revoke = () => {
      if (!current()) return;
      setResult(null);
      setRevoked(true);
      onCapabilityLost?.();
    };
    const checkCapability = async () => {
      try { return await preflight({ signal: operation.signal }); } catch { return null; }
    };
    try {
      // Recheck the exact native capability immediately before execution.
      const before = await checkCapability();
      if (!current()) return;
      if (!matchesScope(before)) { revoke(); return; }
      const reply = await query({ signal: operation.signal });
      if (!current()) return;
      const selected = selectNativeV2ReceiptView(reply);
      // A receipt is evidence only after a fresh, matching read-only native
      // preflight. Revocation, timeout or instance replacement masks it.
      const after = await checkCapability();
      if (!current()) return;
      if (!matchesScope(after)) { revoke(); return; }
      setResult(reply);
      finishFocus();
      setPhase(selected.status === "ready" ? "finished" : "unavailable");
    } catch {
      if (!operation.signal.aborted && epoch === generation.current && readCurrentScope() === scope) {
        setResult(null);
        finishFocus();
        setPhase("unavailable");
      }
    } finally {
      if (controller.current === operation) controller.current = null;
    }
  };

  const statusKey = phase === "checking" ? "teams.syntheticProbe.checking"
    : phase === "finished" ? "teams.syntheticProbe.finished"
      : phase === "cancelled" ? "teams.syntheticProbe.cancelled"
        : phase === "unavailable" ? "teams.syntheticProbe.unavailable"
          : phase === "spent" ? "teams.syntheticProbe.spent" : "teams.syntheticProbe.idle";

  if (revoked) return null;
  return <section className="synthetic-v2-probe" aria-labelledby={titleId} data-testid="synthetic-v2-probe-panel">
    <header className="v2-probe-header">
      <h2 id={titleId}>{t("teams.syntheticProbe.heading")}</h2>
      <span className="v2-probe-badge">{t("teams.syntheticReplay.synthetic")}</span>
    </header>
    <p className="v2-probe-note">{t("teams.syntheticProbe.explain")}</p>
    <div className="v2-probe-actions">
      <button type="button" className="agent-teams-timeline-button agent-teams-timeline-button--primary"
        data-testid="v2-run-probe" aria-disabled={phase !== "idle" || alreadySpent(scope)}
        onClick={event => {
          if (phase !== "idle" || alreadySpent(scope) || readCurrentScope() !== scope) return;
          // Keep a stable focus target even if the button becomes unavailable.
          if (document.activeElement === event.currentTarget) statusRef.current?.focus({ preventScroll: true });
          void run();
        }}>{t("teams.syntheticProbe.run")}</button>
      {phase === "checking" && <button type="button" ref={cancelRef} className="agent-teams-timeline-button"
        data-testid="v2-cancel-probe" onClick={cancel}>{t("teams.syntheticProbe.cancel")}</button>}
    </div>
    <p ref={statusRef} tabIndex={-1} role={phase === "unavailable" ? "alert" : "status"}
      className="v2-probe-status" data-testid="v2-probe-status" data-phase={phase}>{t(statusKey)}</p>
    {(phase === "idle" || phase === "checking" || result !== null) && (
      <SyntheticV2ReplayEvidence receiptResult={result} checking={phase === "checking"} embedded />
    )}
  </section>;
}

/** Shared gate and lifecycle, with an injectable local fixture context
 * only for isolated tests. Nothing is invoked on mount or by polling. */
export function SyntheticV2ProbePanelWithContext({ capability, getEnvironment, preflight, query, onCapabilityLost }: {
  capability?: unknown;
  getEnvironment: () => SyntheticV2ProbeEnvironment;
  preflight: Preflight;
  query: Probe;
  onCapabilityLost?: () => void;
}) {
  const latest = useRef({ capability, getEnvironment });
  latest.current = { capability, getEnvironment };
  const candidateScope = (candidate: unknown) => {
    try { return syntheticV2ProbeScope(candidate, latest.current.getEnvironment()); }
    catch { return null; }
  };
  const readCurrentScope = () => candidateScope(latest.current.capability);
  const scope = readCurrentScope();
  return scope ? <AuthorizedProbePanel key={scope} scope={scope} readCurrentScope={readCurrentScope}
    matchesScope={candidate => candidateScope(candidate) === scope} preflight={preflight} query={query} onCapabilityLost={onCapabilityLost} /> : null;
}

/** Real developer-only panel. Only consumer-issued capability provenance
 * can mount it; both preflight and actual probe retain native gates. */
export function SyntheticV2ProbePanel({ capability, onCapabilityLost }: { capability?: unknown; onCapabilityLost?: () => void }) {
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
  return <SyntheticV2ProbePanelWithContext capability={capability} onCapabilityLost={onCapabilityLost}
    getEnvironment={currentNativeV2Environment} preflight={queryNativeV2ProbeCapability} query={queryNativeV2Receipt} />;
}
