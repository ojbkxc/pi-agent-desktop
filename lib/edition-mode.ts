/** A positive marker from either the compile-time bundle or runtime is
 * sufficient to deny the compatible release channel. A mismatch must never
 * enable stable update access. Actual independent development supplies both. */
export function isIndependentDevelopment(): boolean {
  // Next replaces the public marker at compile time, including in a WebView
  // without a Node process global. Standalone browser fixtures may omit it.
  try {
    if (process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV === "1") return true;
  } catch {
    // Browser-only bundle with no process shim.
  }
  return typeof process !== "undefined" && process.env.PI_AGENT_INDEPENDENT_DEV === "1";
}
