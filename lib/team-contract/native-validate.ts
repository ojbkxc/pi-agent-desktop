/**
 * Optional local Rust wire validation. This checks a caller-supplied JSON string;
 * it neither reads team files nor changes the authoritative server projection.
 */
export const NATIVE_PROJECTION_MAX_BYTES = 1024 * 1024;
const INDEPENDENT_ORIGIN = "http://127.0.0.1:30142";
const VALIDATE_COMMAND = "validate_independent_team_projection";

export type NativeProjectionValidation =
  | { status: "valid" }
  | { status: "invalid"; code: "invalid-projection" | "input-too-large" }
  | { status: "unsupported" }
  | { status: "unavailable" };

interface NativeValidationContext {
  desktop: boolean;
  origin: string;
  invoke(command: string, args: { serialized: string }): Promise<unknown>;
}

/** Pure adapter seam; native authorization is independent of these client-side checks. */
export async function validateNativeProjectionWithContext(
  serialized: string,
  context: NativeValidationContext,
): Promise<NativeProjectionValidation> {
  if (!context.desktop || context.origin !== INDEPENDENT_ORIGIN) return { status: "unsupported" };
  if (typeof serialized !== "string") return { status: "invalid", code: "invalid-projection" };
  // Bound encoding work as well as the final UTF-8 size.
  if (serialized.length > NATIVE_PROJECTION_MAX_BYTES ||
      new TextEncoder().encode(serialized).byteLength > NATIVE_PROJECTION_MAX_BYTES) {
    return { status: "invalid", code: "input-too-large" };
  }
  try {
    const value = await context.invoke(VALIDATE_COMMAND, { serialized });
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { status: "unavailable" };
    const reply = value as Record<string, unknown>;
    if ((reply.status === "valid" || reply.status === "unsupported") && Object.keys(reply).length === 1) {
      return { status: reply.status };
    }
    if (reply.status === "invalid" && Object.keys(reply).length === 2 &&
        (reply.code === "invalid-projection" || reply.code === "input-too-large")) {
      return { status: "invalid", code: reply.code };
    }
  } catch {
    // A missing/failed command on a supposedly supported desktop is not validity.
  }
  return { status: "unavailable" };
}

export function validateNativeProjection(serialized: string): Promise<NativeProjectionValidation> {
  const context: NativeValidationContext = {
    desktop: typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__),
    origin: typeof window !== "undefined" ? window.location.origin : "",
    invoke: async (command, args) => (await import("@tauri-apps/api/core")).invoke(command, args),
  };
  return validateNativeProjectionWithContext(serialized, context);
}
