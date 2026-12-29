/** Explicit fixed synthetic native V2 rehearsal. No user/team paths, supplied
 * commands, polling, V1 fallback, real worker or live migration authority.
 * Native host enforces its own feature, edition, origin and opt-in gates. */
import { verifySyntheticReplayReceiptV2, type SyntheticReplayReceiptV2 } from "./baseline-v2-receipt";
import type { SyntheticPlanV2 } from "./baseline-v2";

export const NATIVE_V2_PROBE_COMMAND = "command_independent_team_v2_probe";
export const NATIVE_V2_PROBE_ROOT = "http://127.0.0.1:30142/";
export const NATIVE_V2_PROBE_RESPONSE_MAX_BYTES = 16 * 1024;
const REQUEST_MAX_BYTES = 4 * 1024;
const TIMEOUT_MS = 15_000;

// Reviewed/pinned independently of any response. Never ship expected receipt
// bytes as a substitute result. The shared tests independently pin this plan.
const FIXTURE_ID = "fixture-v2-dag";
const TEAM_ID = "fixture-v2-dag:v2-team";
const INCARNATION_ID = "fixture-v2-dag:v2-inc:round10";
const PLAN_SHA256 = "e07e8362d4e2f6b1b58d3351c0d03131ad9c6b6a614535a12c9c503e48f3d97e";
const FINAL_HEAD_SHA256 = "89825b6e4df07de3d82ff4b9742129fc1b1c4b93ca6e94b0c9fbac9aea23e000";
const FINAL_REVISION = 9;
function expectedPlan(): SyntheticPlanV2 {
  const member = (suffix: string) => `${FIXTURE_ID}:member:${suffix}`;
  const task = (suffix: string) => `${FIXTURE_ID}:task:${suffix}`;
  return {
    schemaVersion: 2, kind: "synthetic-team-plan-v2", fixtureId: FIXTURE_ID,
    teamId: TEAM_ID, incarnationId: INCARNATION_ID, maxConcurrentTasks: 2,
    members: [
      { memberId: member("lead"), role: "lead" },
      { memberId: member("a"), role: "worker" },
      { memberId: member("b"), role: "worker" },
      { memberId: member("reviewer"), role: "reviewer" },
    ],
    tasks: [
      { taskId: task("a"), ownerId: member("a"), dependencyIds: [] },
      { taskId: task("b"), ownerId: member("b"), dependencyIds: [task("a")] },
      { taskId: task("c"), ownerId: member("a"), dependencyIds: [task("b")] },
      { taskId: task("d"), ownerId: member("b"), dependencyIds: [] },
    ],
  };
}

interface ProbeRequestV2 {
  schemaVersion: 2;
  kind: "synthetic-v2-command-rehearsal";
  requestId: string;
  fixtureId: typeof FIXTURE_ID;
  teamId: typeof TEAM_ID;
  incarnationId: typeof INCARNATION_ID;
  planSha256: typeof PLAN_SHA256;
}
const REJECT_CODES = [
  "invalid_frame", "scope_mismatch", "frame_too_large", "full",
  "fixture_unavailable", "reply_lost", "cleanup_failed", "unsupported_platform",
] as const;
type RejectCode = typeof REJECT_CODES[number];
type DeepReadonly<T> = T extends ReadonlyArray<infer E> ? ReadonlyArray<DeepReadonly<E>>
  : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
export type ReadonlySyntheticReplayReceiptV2 = DeepReadonly<SyntheticReplayReceiptV2>;
type Counts = Readonly<Record<"pending" | "admitted" | "reported" | "accepted" | "rejected", number>>;
type NativeV2Ready = Readonly<{
  status: "ready";
  provenance: "native-fixed-synthetic-rehearsal";
  requestId: string;
  receipt: ReadonlySyntheticReplayReceiptV2;
  counts: Counts;
}>;
type NativeV2Failure =
  | Readonly<{ status: "unsupported"; reason: "outside-native-independent-root" | "native-gate-unsupported" }>
  | Readonly<{ status: "unavailable"; reason: "bridge-error" | "request-id-unavailable" | "timeout" | "cancelled" | "unverified-result" }>
  | Readonly<{ status: "rejected"; code: RejectCode }>
  | Readonly<{ status: "invalid"; reason: "malformed-reply" | "uncorrelated-reply" | "receipt-too-large" | "receipt-verification-failed" }>;
export type NativeV2ProbeResult = NativeV2Ready | NativeV2Failure;
export type NativeV2ReceiptView = NativeV2ProbeResult | Readonly<{ status: "not-requested" }>;

export interface NativeV2ProbeContext {
  desktop: boolean;
  href: string;
  invoke(command: typeof NATIVE_V2_PROBE_COMMAND, args: { serialized: string }): Promise<unknown>;
}
export interface NativeV2ProbeOptions {
  signal?: AbortSignal;
  /** Explicit bounded shorter deadline if needed; never auto-retry. */
  timeoutMs?: number;
}

// Process-local provenance only: a structurally similar object, clone or
// fixture supplied straight to the UI selector is not a native result.
// This is not a cryptographic attestation or a persisted permission.
const issued = new WeakSet<object>();
function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}
function issue(result: NativeV2ProbeResult): NativeV2ProbeResult {
  const frozen = deepFreeze(result);
  issued.add(frozen);
  return frozen;
}
function exactRecord(raw: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Reflect.ownKeys(raw).length !== keys.length) return null;
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const prop = Object.getOwnPropertyDescriptor(raw, key);
    if (!prop || !Object.hasOwn(prop, "value")) return null;
    result[key] = prop.value;
  }
  return result;
}
function rejected(code: unknown): code is RejectCode {
  return typeof code === "string" && (REJECT_CODES as readonly string[]).includes(code);
}
async function verifyReply(raw: unknown, requestId: string): Promise<NativeV2ProbeResult> {
  try {
    const status = raw && typeof raw === "object" ? Object.getOwnPropertyDescriptor(raw, "status")?.value : undefined;
    if (status === "unsupported" && exactRecord(raw, ["status"])) {
      return { status: "unsupported", reason: "native-gate-unsupported" };
    }
    if (status === "rejected") {
      const reply = exactRecord(raw, ["status", "code"]);
      if (reply && rejected(reply.code)) return { status: "rejected", code: reply.code };
      return { status: "invalid", reason: "malformed-reply" };
    }
    if (status !== "reply") return { status: "invalid", reason: "malformed-reply" };
    const reply = exactRecord(raw, ["status", "requestId", "serialized"]);
    if (!reply || typeof reply.serialized !== "string") return { status: "invalid", reason: "malformed-reply" };
    if (reply.requestId !== requestId) return { status: "invalid", reason: "uncorrelated-reply" };
    if (reply.serialized.length > NATIVE_V2_PROBE_RESPONSE_MAX_BYTES
      || new TextEncoder().encode(reply.serialized).byteLength > NATIVE_V2_PROBE_RESPONSE_MAX_BYTES) {
      return { status: "invalid", reason: "receipt-too-large" };
    }
    const receipt = await verifySyntheticReplayReceiptV2(reply.serialized, {
      plan: expectedPlan(), planSha256: PLAN_SHA256, revision: FINAL_REVISION, headSha256: FINAL_HEAD_SHA256,
    });
    const counts = { pending: 0, admitted: 0, reported: 0, accepted: 0, rejected: 0 };
    for (const task of receipt.taskStates) counts[task.state.state]++;
    return { status: "ready", provenance: "native-fixed-synthetic-rehearsal", requestId, receipt, counts };
  } catch {
    // Never return unverifiable bytes, exception messages or a V1 substitute.
    return { status: "invalid", reason: "receipt-verification-failed" };
  }
}

/** One explicit synthetic command, for the actual native wrapper or injected
 * isolated contract tests. Abort/timeout means discard late evidence; it does
 * not claim that the native fixture was cancelled. */
export async function queryNativeV2ReceiptWithContext(
  context: NativeV2ProbeContext, options: NativeV2ProbeOptions = {},
): Promise<NativeV2ProbeResult> {
  if (context.desktop !== true || context.href !== NATIVE_V2_PROBE_ROOT) {
    return issue({ status: "unsupported", reason: "outside-native-independent-root" });
  }
  const signal = options.signal;
  if (signal?.aborted) return issue({ status: "unavailable", reason: "cancelled" });
  let requestId: string;
  try {
    const nonce = globalThis.crypto?.randomUUID();
    if (typeof nonce !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(nonce)) {
      return issue({ status: "unavailable", reason: "request-id-unavailable" });
    }
    requestId = `v2-${nonce}`;
  } catch {
    return issue({ status: "unavailable", reason: "request-id-unavailable" });
  }
  const frame: ProbeRequestV2 = {
    schemaVersion: 2, kind: "synthetic-v2-command-rehearsal", requestId,
    fixtureId: FIXTURE_ID, teamId: TEAM_ID, incarnationId: INCARNATION_ID, planSha256: PLAN_SHA256,
  };
  const serialized = JSON.stringify(frame);
  if (new TextEncoder().encode(serialized).byteLength > REQUEST_MAX_BYTES) {
    return issue({ status: "invalid", reason: "malformed-reply" });
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
    ? Math.min(TIMEOUT_MS, Math.max(1, options.timeoutMs!)) : TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const boundary = new Promise<NativeV2ProbeResult>(resolve => {
    timer = setTimeout(() => resolve({ status: "unavailable", reason: "timeout" }), timeoutMs);
    onAbort = () => resolve({ status: "unavailable", reason: "cancelled" });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  const operation = (async (): Promise<NativeV2ProbeResult> => {
    if (signal?.aborted) return { status: "unavailable", reason: "cancelled" };
    try {
      const reply = await context.invoke(NATIVE_V2_PROBE_COMMAND, { serialized });
      return await verifyReply(reply, requestId);
    } catch {
      return { status: "unavailable", reason: "bridge-error" };
    }
  })();
  try {
    const result = await Promise.race([operation, boundary]);
    // An abort that won while crypto verified must not publish ready.
    return issue(signal?.aborted ? { status: "unavailable", reason: "cancelled" } : result);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function nativeRootPresent(): boolean {
  if (typeof window === "undefined" || window.location.href !== NATIVE_V2_PROBE_ROOT) return false;
  const bridge = (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return !!bridge && typeof bridge.invoke === "function";
}
/** No automatic invocation: the future isolated developer surface may call
 * this explicitly. The native host, not browser flags, permits the command. */
export async function queryNativeV2Receipt(options: NativeV2ProbeOptions = {}): Promise<NativeV2ProbeResult> {
  const result = await queryNativeV2ReceiptWithContext({
    desktop: nativeRootPresent(),
    href: typeof window !== "undefined" ? window.location.href : "",
    invoke: async (command, args) => (await import("@tauri-apps/api/core")).invoke(command, args),
  }, options);
  // Page context may have changed while invoke or verification was pending.
  return result.status === "ready" && !nativeRootPresent()
    ? issue({ status: "unsupported", reason: "outside-native-independent-root" }) : result;
}

/** UI receives verified, frozen synthetic evidence or an explicit non-ready
 * state. JSON clones, even of an actual receipt, cannot assert provenance. */
export function selectNativeV2ReceiptView(input: unknown | null): NativeV2ReceiptView {
  if (input === null) return Object.freeze({ status: "not-requested" });
  if (input && typeof input === "object" && issued.has(input)) return input as NativeV2ProbeResult;
  return issue({ status: "unavailable", reason: "unverified-result" });
}
