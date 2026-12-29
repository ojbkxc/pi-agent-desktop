/** Read-only capability preflight for the fixed V2 synthetic rehearsal.
 * The browser's edition/URL/bridge checks are denial gates, never authority.
 * Only a strictly correlated native response creates process-local provenance.
 * Host independently verifies all gates again before any actual probe. */
import { isIndependentDevelopment } from "@/lib/edition-mode";
import { NATIVE_V2_PROBE_ROOT } from "./native-v2-probe";

export const NATIVE_V2_CAPABILITY_COMMAND = "preflight_independent_team_v2_probe";
const CAPABILITY_TIMEOUT_MS = 5_000;

export type SyntheticV2ProbeEnvironment = Readonly<{
  independentDevelopment: boolean;
  nativeBridgePresent: boolean;
  href: string;
}>;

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

export interface NativeV2CapabilityContext extends SyntheticV2ProbeEnvironment {
  invoke(command: typeof NATIVE_V2_CAPABILITY_COMMAND, args: { requestId: string }): Promise<unknown>;
}
export interface NativeV2CapabilityOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

const issued = new WeakSet<object>();
function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input) || Reflect.ownKeys(input).length !== keys.length) return null;
  const fields: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return null;
    fields[key] = descriptor.value;
  }
  return fields;
}

export function nativeV2EnvironmentAllowed(environment: SyntheticV2ProbeEnvironment): boolean {
  return environment.independentDevelopment === true && environment.nativeBridgePresent === true && environment.href === NATIVE_V2_PROBE_ROOT;
}

export function currentNativeV2Environment(): SyntheticV2ProbeEnvironment {
  if (typeof window === "undefined") return { independentDevelopment: false, nativeBridgePresent: false, href: "" };
  const bridge = (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return {
    independentDevelopment: isIndependentDevelopment(),
    nativeBridgePresent: typeof bridge?.invoke === "function",
    href: window.location.href,
  };
}

function verifyReply(input: unknown, requestId: string): VerifiedSyntheticV2ProbeCapability | null {
  const reply = exactRecord(input, ["status", "requestId", "capability"]);
  if (!reply || reply.status !== "verified" || reply.requestId !== requestId) return null;
  const fields = exactRecord(reply.capability, [
    "schemaVersion", "kind", "edition", "root", "feature", "queryFeature", "queryOptIn", "v2OptIn", "isolatedRunner", "instanceId", "capabilityId",
  ]);
  if (!fields || fields.schemaVersion !== 1 || fields.kind !== "native-independent-v2-rehearsal-capability"
    || fields.edition !== "independent-dev" || fields.root !== NATIVE_V2_PROBE_ROOT || fields.feature !== "independent-v2-probe"
    || fields.queryFeature !== true || fields.queryOptIn !== true || fields.v2OptIn !== true || fields.isolatedRunner !== true
    || typeof fields.instanceId !== "string" || !/^[0-9a-f]{64}$/u.test(fields.instanceId)
    || typeof fields.capabilityId !== "string" || !/^[0-9a-f]{64}$/u.test(fields.capabilityId)) return null;
  // IDs are opaque process markers, not authorization tokens. Never
  // expose them, rejection causes, native paths or exception details as UI.
  return Object.freeze(fields) as unknown as VerifiedSyntheticV2ProbeCapability;
}

/** Exact locally issued object only; cloned/forged structure is not trusted.
 * This is process-local provenance, not cryptographic native attestation. */
export function selectNativeV2ProbeCapability(input: unknown): VerifiedSyntheticV2ProbeCapability | null {
  return input && typeof input === "object" && issued.has(input) ? input as VerifiedSyntheticV2ProbeCapability : null;
}

export function syntheticV2ProbeScope(capability: unknown, environment: SyntheticV2ProbeEnvironment): string | null {
  if (!nativeV2EnvironmentAllowed(environment)) return null;
  const verified = selectNativeV2ProbeCapability(capability);
  return verified ? JSON.stringify([verified.instanceId, verified.capabilityId, verified.root]) : null;
}

/** Explicit read-only preflight or isolated injected test context. It does
 * not dispatch the rehearsal; unsupported, malformed, timeout, cancellation
 * and any native failure collapse to null. Never retries or reads user paths. */
export async function queryNativeV2ProbeCapabilityWithContext(
  context: NativeV2CapabilityContext, options: NativeV2CapabilityOptions = {},
): Promise<VerifiedSyntheticV2ProbeCapability | null> {
  if (!nativeV2EnvironmentAllowed(context) || options.signal?.aborted) return null;
  let requestId: string;
  try {
    const nonce = globalThis.crypto?.randomUUID();
    if (typeof nonce !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(nonce)) return null;
    requestId = "cap-" + nonce;
  } catch { return null; }
  const signal = options.signal;
  const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
    ? Math.min(CAPABILITY_TIMEOUT_MS, Math.max(1, options.timeoutMs!)) : CAPABILITY_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const boundary = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    onAbort = () => resolve(null);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  const operation = (async () => {
    if (signal?.aborted) return null;
    try {
      const response = await context.invoke(NATIVE_V2_CAPABILITY_COMMAND, { requestId });
      return verifyReply(response, requestId);
    } catch { return null; }
  })();
  try {
    const capability = await Promise.race([operation, boundary]);
    if (capability && !signal?.aborted && nativeV2EnvironmentAllowed(context)) {
      issued.add(capability);
      return capability;
    }
    return null;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Real production wrapper. The optional capability read is independent of
 * the execution command and stays hidden if no native producer is available. */
export async function queryNativeV2ProbeCapability(options: NativeV2CapabilityOptions = {}): Promise<VerifiedSyntheticV2ProbeCapability | null> {
  const environment = currentNativeV2Environment();
  const capability = await queryNativeV2ProbeCapabilityWithContext({
    ...environment,
    invoke: (command, args) => import("@tauri-apps/api/core").then(api => api.invoke(command, args)),
  }, options);
  return capability && nativeV2EnvironmentAllowed(currentNativeV2Environment()) && !options.signal?.aborted ? capability : null;
}
