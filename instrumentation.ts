export async function register(): Promise<void> {
  // Next builds this file for both the Node and the Edge instrumentation entry.
  // The Edge graph rejects Node APIs, so `process.on` and undici live in
  // ./instrumentation-node, reached only through this compile-time-eliminated
  // NEXT_RUNTIME branch. An early `return` instead of this `if` would leave the
  // Node calls in the Edge module.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const privateStartupMarker = process.env.PIXH_NATIVE_CUSTODY_FIXTURE === "1" && process.env.PIXH_WINDOWS_STANDALONE_CUSTODY === "1"
      ? Reflect.get(globalThis, Symbol.for("pixh.private.windows-standalone-startup")) : undefined;
    const markPrivateStartup = (stage: "instrumentation-import-begin" | "instrumentation-import-end" | "instrumentation-register-begin" | "instrumentation-register-end" | "instrumentation-register-return" | "after-register-microtask") => {
      if (typeof privateStartupMarker === "function") try { privateStartupMarker(stage); } catch { /* diagnostic only */ }
    };
    // 这两段各自可能很贵，分开记账才能定位（实测 `Ready` 到第一条 `[public-access]` 之间有
    // 3.5 秒零日志，而 `applyNetworkProxy` 只占 45ms、各子系统也都 <200ms —— 差值就在
    // **这个动态 import** 上：它要一次拉起 scheduler / autofix / campaign / keepalive /
    // relay / public-access 那几百个模块）。
    markPrivateStartup("instrumentation-import-begin");
    const importStartedAt = Date.now();
    const { registerNodeInstrumentation } = await import("./instrumentation-node");
    const importMs = Date.now() - importStartedAt;
    markPrivateStartup("instrumentation-import-end");
    if (importMs >= 50) {
      console.error(`[Pi Agent] instrumentation: import took ${importMs} ms`);
    }
    markPrivateStartup("instrumentation-register-begin");
    const registerStartedAt = Date.now();
    registerNodeInstrumentation();
    const registerMs = Date.now() - registerStartedAt;
    markPrivateStartup("instrumentation-register-end");
    if (registerMs >= 50) {
      console.error(`[Pi Agent] instrumentation: register took ${registerMs} ms`);
    }
    queueMicrotask(() => markPrivateStartup("after-register-microtask"));
    markPrivateStartup("instrumentation-register-return");
  }
}

// Settings › General › "Send error reports and usage data": an error a route or
// page did not catch is counted (scrubbed first) in lib/telemetry/store.ts.
export async function onRequestError(
  error: unknown,
  _request: { path: string; method: string },
  context: { routePath?: string; routeType?: string },
): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { recordErrorValue } = await import("./lib/telemetry/store");
    const where = [context?.routeType, context?.routePath].filter(Boolean).join(" ");
    recordErrorValue("server", error, where || undefined);
  } catch {
    // Reporting never raises.
  }
}
