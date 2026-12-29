/**
 * A read-only local worker observation port. It deliberately does not call
 * controller.get(): Pi's result waiter projects an orphaned run as interrupted
 * so callers can stop polling, but host contact loss must not become an
 * execution exit or a retry decision in the independent orchestration domain.
 *
 * Process-local execution bindings are opaque and non-serializable. A durable
 * attempt ID is NOT proven by Pi's reused session ID, start timestamp or
 * parent tool call ID. Do not use this port to admit work, release capacity,
 * resend a message or accept a result.
 */
import type { SubagentRunInfo } from "./subagents";

export interface LocalWorkerScope {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly parentToolCallId: string;
}

declare const leaseBrand: unique symbol;
export type LocalWorkerObservationLease = { readonly [leaseBrand]: never };
export type WorkerObservationUnavailable = {
  readonly status: "unavailable";
  readonly reason: "invalid-scope" | "missing-run" | "scope-mismatch" | "unknown-lease" | "superseded";
};
export type WorkerObservationBinding =
  | { readonly status: "bound"; readonly lease: LocalWorkerObservationLease }
  | WorkerObservationUnavailable;
export type LocalWorkerObservation =
  | WorkerObservationUnavailable
  | {
      readonly status: "observed";
      readonly scope: LocalWorkerScope;
      readonly authority: "process-local";
      readonly attemptId: null;
      readonly delivery: "unknown";
      readonly host: "alive" | "unknown";
      /** Pi's wrapper busy flag spans compaction/retry/queued prompts; it is
       * not a worker's independently reported agent activity. */
      readonly sessionActivity: "busy" | "idle" | "unknown";
      readonly activity: "unknown";
      readonly runPhase: "queued" | "starting" | "active" | "settled" | "unknown";
      readonly settlement: null | {
        readonly outcome: "completed" | "failed" | "aborted";
        readonly completedAt: string;
        readonly resultReported: boolean;
      };
      readonly cancellation: "requested" | "not-observed";
      readonly acceptance: "unknown";
    };

/** Read-only commands; mutating launch/deliver/cancel effects are intentionally
 * absent from this port. A future effectful port needs a durable intent ID and
 * independently reconciled receipt, not a call to observe(). */
export interface OwnedWorkerObservationPort {
  bind(scope: LocalWorkerScope): WorkerObservationBinding;
  observe(lease: LocalWorkerObservationLease): LocalWorkerObservation;
}

type LocalRun = {
  run: Pick<SubagentRunInfo, "sessionId" | "parentSessionId" | "parentToolCallId" | "status" | "completedAt" | "result">;
  active: boolean;
  abortRequested: boolean;
};
type LocalWrapper = {
  readonly sessionId: string;
  isAlive(): boolean;
  isRunning(): boolean;
};
type LocalRegistry = {
  __piSubagentRuns?: Map<string, LocalRun>;
  __piSessions?: Map<string, LocalWrapper>;
};
type Binding = {
  scope: LocalWorkerScope;
  stored: WeakRef<LocalRun>;
  wrapper: WeakRef<LocalWrapper> | undefined;
};
const unavailable = (reason: WorkerObservationUnavailable["reason"]): WorkerObservationUnavailable => ({ status: "unavailable", reason });
const validIdentity = (value: unknown): value is string => typeof value === "string" && !!value.trim();

function scopeMatches(scope: LocalWorkerScope, stored: LocalRun): boolean {
  return !!stored.run && stored.run.sessionId === scope.sessionId &&
    stored.run.parentSessionId === scope.parentSessionId &&
    stored.run.parentToolCallId === scope.parentToolCallId;
}

function localObservation(binding: Binding, stored: LocalRun, wrapper: LocalWrapper | undefined): LocalWorkerObservation {
  const { scope } = binding;
  let host: "alive" | "unknown" = "unknown";
  let sessionActivity: "busy" | "idle" | "unknown" = "unknown";
  // A replacement wrapper may represent a later turn of the same Pi session.
  // It is not evidence for this binding. Nor does false isAlive prove exit.
  // Do not retain a dead wrapper/run merely because a read lease was kept,
  // and do not revive wrapper authority after an observed replacement gap.
  if (wrapper !== binding.wrapper?.deref()) binding.wrapper = undefined;
  if (wrapper && wrapper === binding.wrapper?.deref()) {
    try {
      if (wrapper.sessionId === scope.sessionId && wrapper.isAlive() === true) {
        host = "alive";
        const running = wrapper.isRunning();
        if (running === true) sessionActivity = "busy";
        if (running === false) sessionActivity = "idle";
      }
    } catch {
      host = "unknown";
      sessionActivity = "unknown";
    }
  }

  const run = stored.run;
  let runPhase: "queued" | "starting" | "active" | "settled" | "unknown" = "unknown";
  let settlement: Extract<LocalWorkerObservation, {status: "observed"}>["settlement"] = null;
  // A current run's explicit settlement is separate from a live/idle
  // session, and a cancellation request is not an aborted result.
  if ((run.status === "completed" || run.status === "failed" || run.status === "aborted") &&
      typeof run.completedAt === "string" && Number.isFinite(Date.parse(run.completedAt))) {
    runPhase = "settled";
    settlement = {
      outcome: run.status,
      completedAt: run.completedAt,
      resultReported: typeof run.result === "string" && run.result.length > 0,
    };
  } else if (stored.active === true) {
    if (run.status === "queued") runPhase = "queued";
    if (run.status === "starting") runPhase = "starting";
    if (run.status === "running") runPhase = "active";
  }
  return {
    status: "observed", scope, authority: "process-local", attemptId: null,
    delivery: "unknown", host, sessionActivity, activity: "unknown", runPhase, settlement,
    cancellation: stored.abortRequested === true ? "requested" : "not-observed",
    acceptance: "unknown",
  };
}

/** Only peeks existing process maps, never initializes a registry or opens a
 * session file. Weak leases become invalid once the exact run object leaves
 * the map; restoring a serialized ID cannot reconstruct authority. */
export function createOwnedWorkerObservationPort(): OwnedWorkerObservationPort {
  const bindings = new WeakMap<LocalWorkerObservationLease, Binding>();
  const current = () => globalThis as unknown as LocalRegistry;
  const lookupRun = (id: string) => {
    const map = current().__piSubagentRuns;
    return map instanceof Map ? map.get(id) : undefined;
  };
  const lookupWrapper = (id: string) => {
    const map = current().__piSessions;
    return map instanceof Map ? map.get(id) : undefined;
  };

  return {
    bind(scope) {
      if (!scope || !validIdentity(scope.sessionId) || !validIdentity(scope.parentSessionId) || !validIdentity(scope.parentToolCallId)) {
        return unavailable("invalid-scope");
      }
      const stored = lookupRun(scope.sessionId);
      if (!stored) return unavailable("missing-run");
      if (!scopeMatches(scope, stored)) return unavailable("scope-mismatch");
      const copy = Object.freeze({
        sessionId: scope.sessionId, parentSessionId: scope.parentSessionId, parentToolCallId: scope.parentToolCallId,
      });
      const lease = Object.freeze({}) as LocalWorkerObservationLease;
      const wrapper = lookupWrapper(scope.sessionId);
      bindings.set(lease, { scope: copy, stored: new WeakRef(stored), wrapper: wrapper ? new WeakRef(wrapper) : undefined });
      return { status: "bound", lease };
    },
    observe(lease) {
      if (typeof lease !== "object" || lease === null) return unavailable("unknown-lease");
      const binding = bindings.get(lease);
      if (!binding) return unavailable("unknown-lease");
      const current = lookupRun(binding.scope.sessionId);
      if (!current || current !== binding.stored.deref() || !scopeMatches(binding.scope, current)) {
        // The state is not safe to attribute; retain no claim that the old
        // execution exited or settled because its registry entry disappeared.
        bindings.delete(lease);
        return unavailable("superseded");
      }
      return localObservation(binding, current, lookupWrapper(binding.scope.sessionId));
    },
  };
}
