"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isIndependentDevelopment } from "@/lib/edition-mode";
import {
  NATIVE_V2_PROBE_ROOT,
  queryNativeV2Receipt,
  selectNativeV2ReceiptView,
  type NativeV2ProbeOptions,
  type NativeV2ProbeResult,
} from "@/lib/team-contract/native-v2-probe";
import { SyntheticV2ReplayEvidence } from "./SyntheticV2ReplayEvidence";

/** The future native preflight must verify *all* host-side gates and issue a
 * fresh, instance-bound capability. Browser flags, CI results and presence
 * of the invocation bridge cannot serve as that proof. No such preflight
 * currently exists; this component has no production mount or producer.
 *
 * This shape only validates the caller's already-verified capability; it
 * is not an attestation, and cannot authorize IPC or replace native gates.
 */
export type VerifiedSyntheticV2ProbeCapability = Readonly<{
  schemaVersion: 1;
  kind: "native-independent-v2-rehearsal-capability";
  edition: "independent-dev";
  root: typeof NATIVE_V2_PROBE_ROOT;
  feature: "independent-v2-probe";
  queryFeature: true;
  queryOptIn: true;
  v2OptIn: true;
  isolatedRunner: true;
  instanceId: string;
  capabilityId: string;
}>;

export type SyntheticV2ProbeEnvironment = Readonly<{
  independentDevelopment: boolean;
  nativeBridgePresent: boolean;
  href: string;
}>;

function exactCapability(input: unknown): VerifiedSyntheticV2ProbeCapability | null {
  const keys = ["schemaVersion", "kind", "edition", "root", "feature", "queryFeature", "queryOptIn", "v2OptIn", "isolatedRunner", "instanceId", "capabilityId"] as const;
  if (!input || typeof input !== "object" || Array.isArray(input) || Reflect.ownKeys(input).length !== keys.length) return null;
  const fields: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return null;
    fields[key] = descriptor.value;
  }
  const id = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{16,128}$/u.test(value);
  if (fields.schemaVersion !== 1 || fields.kind !== "native-independent-v2-rehearsal-capability"
    || fields.edition !== "independent-dev" || fields.root !== NATIVE_V2_PROBE_ROOT || fields.feature !== "independent-v2-probe"
    || fields.queryFeature !== true || fields.queryOptIn !== true || fields.v2OptIn !== true || fields.isolatedRunner !== true
    || !id(fields.instanceId) || !id(fields.capabilityId)) return null;
  return fields as unknown as VerifiedSyntheticV2ProbeCapability;
}

/** Deny by default, including test fixtures. No other origin, edition or
 * partial/boolean capability may expose a rehearsal action. */
export function syntheticV2ProbeScope(
  capability: unknown,
  environment: SyntheticV2ProbeEnvironment,
): string | null {
  if (environment.independentDevelopment !== true || environment.nativeBridgePresent !== true || environment.href !== NATIVE_V2_PROBE_ROOT) return null;
  try {
    const verified = exactCapability(capability);
    return verified ? JSON.stringify([verified.instanceId, verified.capabilityId, verified.root]) : null;
  } catch { return null; }
}

function currentNativeEnvironment(): SyntheticV2ProbeEnvironment {
  if (typeof window === "undefined") return { independentDevelopment: false, nativeBridgePresent: false, href: "" };
  const bridge = (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return {
    independentDevelopment: isIndependentDevelopment(),
    nativeBridgePresent: typeof bridge?.invoke === "function",
    href: window.location.href,
  };
}

type Probe = (options: NativeV2ProbeOptions) => Promise<NativeV2ProbeResult>;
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

function AuthorizedProbePanel({ scope, readCurrentScope, query }: {
  scope: string; readCurrentScope: () => string | null; query: Probe;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const statusRef = useRef<HTMLParagraphElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const controller = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const [phase, setPhase] = useState<Phase>(() => alreadySpent(scope) ? "spent" : "idle");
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
    try {
      const reply = await query({ signal: operation.signal });
      if (operation.signal.aborted || epoch !== generation.current || readCurrentScope() !== scope) return;
      // Preserve the exact consumer-issued object; do not reconstruct or
      // convert it to JSON. A forged ready-shaped reply is never shown.
      const selected = selectNativeV2ReceiptView(reply);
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
export function SyntheticV2ProbePanelWithContext({ capability, getEnvironment, query }: {
  capability?: unknown;
  getEnvironment: () => SyntheticV2ProbeEnvironment;
  query: Probe;
}) {
  const latest = useRef({ capability, getEnvironment });
  latest.current = { capability, getEnvironment };
  const readCurrentScope = () => {
    try { return syntheticV2ProbeScope(latest.current.capability, latest.current.getEnvironment()); }
    catch { return null; }
  };
  const scope = readCurrentScope();
  return scope ? <AuthorizedProbePanel key={scope} scope={scope} readCurrentScope={readCurrentScope} query={query} /> : null;
}

/** Future developer-only native entry. The trusted preflight must be
 * supplied explicitly; no ordinary team page can enable it today. */
export function SyntheticV2ProbePanel({ capability }: { capability?: unknown }) {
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
  return <SyntheticV2ProbePanelWithContext capability={capability}
    getEnvironment={currentNativeEnvironment} query={queryNativeV2Receipt} />;
}
