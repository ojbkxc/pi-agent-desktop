import { configureHttpDispatcher, installHttpDispatcher, readHttpIdleTimeoutMs } from "@/lib/http-dispatcher";
import { applyNetworkProxy } from "@/lib/network-proxy";
import { closeAllAgentEventStreams } from "@/lib/agent-event-stream";
import { restartRelayFromConfig } from "@/lib/relay/runtime";
import { restartPublicAccessFromConfig } from "@/lib/public-access/runtime";
import { applyCodemodeWorkerDefault } from "@/lib/codemode-workers";
import { recordErrorValue, recordUsage } from "@/lib/telemetry/store";
import { startTelemetryUploader, stopTelemetryForShutdown } from "@/lib/telemetry/uploader";
import { takeDesktopApiToken } from "@/lib/desktop-server-token";

/**
 * 启动分段计时。
 *
 * 为什么需要：桌面壳有个「事件循环被阻塞 N 秒」的看门狗，实测每次启动打两条
 * （3.5–15 秒），而 Next 报 `Ready in 0ms` 之后到 public-access 第一次输出之间有 **2.8 秒
 * 零日志**的空档（profile 拿不到——进程被 SIGKILL 时来不及写盘）。这段时间全落在下面这一串
 * 同步 `start*()` 调用里，但没有任何一处记录它自己花了多久。
 *
 * 所以给每一段打一条：`instrumentation: <name> took N ms`，只在超过 50ms 时打，正常启动
 * 安静，慢启动一眼看出是谁。埋点本身是纯计时，不影响行为。
 */
function timed<T>(name: string, run: () => T): T {
  const startedAt = Date.now();
  try {
    return run();
  } finally {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= 50) console.error(`[Pi Agent] instrumentation: ${name} took ${elapsed} ms`);
  }
}

/** 异步版的同一件事（不 await，只在它自己完成时记账）。 */
function timedAsync(name: string, run: () => Promise<unknown>): void {
  const startedAt = Date.now();
  void run()
    .catch(() => undefined)
    .finally(() => {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 50) console.error(`[Pi Agent] instrumentation: ${name} took ${elapsed} ms`);
    });
}

export function registerNodeInstrumentation(): void {
  // Before anything can spawn: the desktop token moves from process.env into
  // memory, so no subprocess (an extension's included) inherits it.
  takeDesktopApiToken();

  // Before any session can run a codemode script (lib/codemode-workers.ts).
  applyCodemodeWorkerDefault();

  // The pi CLI applies settings' `httpIdleTimeoutMs` to the same undici
  // body/header timeouts, so a Web UI session gets the timeout the user
  // configured. Without it the built-in five minutes aborts a provider stream
  // that stays quiet for longer, which a CLI session tolerates.
  timed("http-dispatcher", () => configureHttpDispatcher(readHttpIdleTimeoutMs()));

  // 网络代理（设置 › 通用 › 网络代理）：把保存的档位写进 HTTP_PROXY / HTTPS_PROXY / NO_PROXY，
  // 再 force 重装 dispatcher —— node 的 fetch 不读系统代理，模型请求要走出去得靠这一步。
  // 必须排在 configureHttpDispatcher() 之后（这里要覆盖它在无代理环境下装的那个实例）。
  // 设置读不出来、系统探测失败都不该拦住启动，所以整段只记一行日志。
  //
  // 这一项以前没计时，而它恰好是启动期最后一个大的同步块：Windows 上探测系统代理要读注册表
  // （WinINET 设置），实测 `preparing/started` 与 `Ready` 之间有 3.5 秒零日志的空档就落在这里。
  // 代理重装 dispatcher 时用的是 env 口径的默认超时，会盖掉上面那个 settings 口径的
  // `httpIdleTimeoutMs`；所以代理落定后再 force 装一次，把 settings 的超时装回去（启动期
  // 还没有任何请求，重装是安全的）。
  const privateStartupMarker = process.env.PIXH_NATIVE_CUSTODY_FIXTURE === "1" && process.env.PIXH_WINDOWS_STANDALONE_CUSTODY === "1"
    ? Reflect.get(globalThis, Symbol.for("pixh.private.windows-standalone-startup")) : undefined;
  const markPrivateStartup = (stage: "background-jobs-import-begin" | "background-jobs-import-end" | "network-proxy-done") => {
    if (typeof privateStartupMarker === "function") try { privateStartupMarker(stage); } catch { /* diagnostic only */ }
  };

  timedAsync("network-proxy", () =>
    applyNetworkProxy()
      .then(() => {
        installHttpDispatcher({ force: true, timeoutMs: readHttpIdleTimeoutMs() });
      })
      .catch((error) => {
        console.error(
          "[network-proxy] could not apply the saved setting:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        markPrivateStartup("network-proxy-done");
      }));

  // Provider 中断自愈：扫描 ~/.pi/agent/pi-web/outages/ 里的挂起记录，按退避探测并在
  // 上游恢复后自动续跑（每 30s 扫一次；同一开关族）。懒加载调度器与 rpc-manager。
  if (process.env.PI_WEB_DISABLE_SCHEDULER !== "1") {
    void import("@/lib/outage/live")
      .then(({ startLiveOutageScheduler }) => startLiveOutageScheduler())
      .catch((error) => {
        console.error("[outage] scheduler did not start:", error instanceof Error ? error.message : error);
      });
  }

  // /goal 的「按计划重复」：间隔可能长达 1d，等待空档里没有任何会话事件（agent_settled
  // 只在一轮跑完时触发），会话会先被 idle 驱逐 —— 必须有一条进程级 tick 按 nextRunAt
  // 把下一轮投出去。同一开关族；只扫 `intervalMs > 0` 的目标，连续续跑不受影响。
  if (process.env.PI_WEB_DISABLE_SCHEDULER !== "1") {
    void import("@/lib/goal/goal-repeat")
      .then(async ({ startGoalRepeatSchedulerLoop, buildDefaultGoalRepeatDeps }) => {
        startGoalRepeatSchedulerLoop(await buildDefaultGoalRepeatDeps());
      })
      .catch((error) => {
        console.error("[goal-repeat] scheduler did not start:", error instanceof Error ? error.message : error);
      });
  }

  // The relay connection (Settings › Remote relay) must also come up without a page:
  // a phone reaches this computer through it.
  if (process.env.PI_WEB_DISABLE_RELAY !== "1") {
    timedAsync("relay", () => restartRelayFromConfig().catch((error) => {
      console.error("[relay] could not start:", error instanceof Error ? error.message : error);
    }));
  }

  // The Cloudflare tunnel (Settings › Public access) restores only when the user
  // turned on auto-start; it refuses to run without a web password. Tests and
  // e2e runs set PI_WEB_DISABLE_TUNNEL=1 so nothing dials out.
  if (process.env.PI_WEB_DISABLE_TUNNEL !== "1") {
    timedAsync("public-access", () => restartPublicAccessFromConfig().catch((error) => {
      console.error("[public-access] could not start:", error instanceof Error ? error.message : error);
    }));
  }

  // 后台命令（bash_background）：上个进程遗留的 `running` 记录随进程一起死了，
  // 这里结算成 interrupted —— 否则 UI 会把它们永远显示成「还在跑」。纯本地文件操作，
  // 与调度开关族无关（即使调度静默也要结算，否则状态是错的）。
  // 惰性 import：service → runtime → pi-coding-agent（getShellConfig），
  // 顶层引入会把整个 SDK 拖进 register()，而它必须返回得快（下方就有一条预热 import 的注释）。
  markPrivateStartup("background-jobs-import-begin");
  void import("@/lib/background-jobs/service")
    .then(({ initBackgroundJobs }) => {
      markPrivateStartup("background-jobs-import-end");
      const settled = initBackgroundJobs();
      if (settled.length > 0) console.log(`[pi-web] 结算了 ${settled.length} 条遗留的后台命令记录`);
    })
    .catch((error) => {
      markPrivateStartup("background-jobs-import-end");
      console.error("[pi-web] 后台命令记录结算失败:", error instanceof Error ? error.message : error);
    });

  // 常驻会话（pin）：liveness provider 只活在进程内，重启即全部消失。
  // 这里是「重启后把 pin 补回来」的第二道保险（第一道是扩展的 session_start）。
  // store 也是静态资源，但同样走惰性 import 以保持 register() 轻。
  void import("@/lib/pinned-sessions/store")
    .then(({ ensurePinnedRegistrations }) => {
      const { pinned } = ensurePinnedRegistrations();
      if (pinned.length > 0) console.log(`[pi-web] 已恢复 ${pinned.length} 个常驻会话`);
    })
    .catch((error) => {
      console.error("[pi-web] 常驻会话注册失败:", error instanceof Error ? error.message : error);
    });

  // In production Next 16 answers SIGINT/SIGTERM with server.close() and waits
  // for every connection to end, without a timeout. SSE streams only end when
  // the client disconnects, so close them here or the process never exits.
  const shutdownStreams = () => {
    closeAllAgentEventStreams();
    stopTelemetryForShutdown();
  };
  process.on("SIGINT", shutdownStreams);
  process.on("SIGTERM", shutdownStreams);

  // Settings › General › "Send error reports and usage data" (lib/telemetry/).
  // The monitor only observes a crash; it never changes whether the process exits.
  // An unhandled rejection is only listened to when something else already
  // handles them, since a first listener would turn Node's crash into a log line.
  recordUsage("app.start");
  process.on("uncaughtExceptionMonitor", (error) => recordErrorValue("server", error, "uncaught"));
  if (process.listenerCount("unhandledRejection") > 0) {
    process.on("unhandledRejection", (reason) => recordErrorValue("server", reason, "unhandled-rejection"));
  }
  if (process.env.PI_WEB_DISABLE_TELEMETRY_UPLOAD !== "1") startTelemetryUploader();

  // Everything above stays off the pi SDK (lib/startup-graph.test.mjs): Next
  // awaits register() before it answers the first request, and that request is
  // the desktop shell's identity probe, which gates creating the window. With
  // the SDK in this graph the probe waited for about a thousand module files,
  // tens of seconds on Windows with a virus scanner (#299). The work that needs
  // the SDK starts a moment later instead, so the window and the page come up
  // first; a route that needs the SDK sooner imports it itself.
  setTimeout(startSdkBackgroundWork, SDK_BACKGROUND_WORK_DELAY_MS);

  // Next evaluates a route's code on its first request, so the first
  // /api/sessions used to pay for importing the whole pi SDK, seconds on
  // Windows (#964). A failure is left for the routes' own import to report.
  //
  // 但它和**首个请求**抢主线程：实测 identity 那条只读环境变量的极轻路由要 4655ms，期间
  // 事件循环被占 4431ms——那 4.4 秒不是路由自己的，是这个预热 import 的解码/编译在主线程上
  // 跑。「注意(overlap)」的假设只在浏览器慢于 import 时成立。
  //
  // 第一版修法是「延后 1.5 秒」，实测**只挪不消**：首响应从 4655ms 降到 76ms（对了），但
  // 阻塞挪到了连接之前（首个连接 +1.0s → +4.6s），总时长没省。
  //
  // 现在的口径：等**首个响应真的发出**再预热。launcher 的探针在 `finish` 时置
  // `globalThis.__piFirstResponseSent`，这里轮询它，最多等 10 秒（探针不来也不能永远不预热）。
  const warmUp = () => {
    const startedAt = Date.now();
    void import("@earendil-works/pi-coding-agent")
      .catch(() => undefined)
      .finally(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= 50) console.error(`[Pi Agent] instrumentation: sdk-warmup took ${elapsed} ms`);
      });
  };
  /**
   * 首响应之后再多等多久才预热。
   *
   * **默认 0，且 0 的语义是「等到首响应就开」**——不是「立刻预热」。之前把默认写成 0 又把
   * 0 解释成「立即」，于是闸门从来没启用过：实测 `sdk-warmup took 154 ms` 出现在首响应
   * **之前**，那 4.5 秒阻塞原样存在。想恢复旧的「立刻预热」用 `-1`（负值）。
   */
  const warmDelayMs = Number.parseInt(process.env.PI_WEB_WARMUP_DELAY_MS ?? "0", 10);
  if (Number.isFinite(warmDelayMs) && warmDelayMs < 0) {
    // 对照/排查用：不等首响应，register() 一生效就预热（旧行为）。
    warmUp();
  } else {
    const delay = Number.isFinite(warmDelayMs) && warmDelayMs > 0 ? warmDelayMs : 0;
    const deadline = Date.now() + 10_000;
    const waitForFirstResponse = (): void => {
      if ((globalThis as { __piFirstResponseSent?: boolean }).__piFirstResponseSent === true || Date.now() >= deadline) {
        const timer = setTimeout(warmUp, delay);
        timer.unref?.();
        return;
      }
      const again = setTimeout(waitForFirstResponse, 100);
      again.unref?.();
    };
    waitForFirstResponse();
  }
}

/** Long enough for the shell's probe and the first page to be served first. */
const SDK_BACKGROUND_WORK_DELAY_MS = 3_000;

function startSdkBackgroundWork(): void {
  // Scheduled tasks must fire without anyone having opened a page, and the
  // packaged app keeps this server alive while its window is hidden in the tray.
  // The scheduler's catch-up rules cover a slot that fell due in these seconds.
  if (process.env.PI_WEB_DISABLE_SCHEDULER !== "1") {
    void import("@/lib/scheduled-tasks")
      .then(({ startScheduler }) => {
        timed("scheduler", () => startScheduler());
      })
      .catch((error) => {
        console.error("[scheduled-tasks] could not start:", error instanceof Error ? error.message : error);
      });
  }

  // 自动修 Bug 的任务接续：进程重启后把孤儿任务重新驱动（每 60s 扫一次，同一开关族）。
  if (process.env.PI_WEB_DISABLE_SCHEDULER !== "1") {
    void import("@/lib/autofix/runner")
      .then(({ startAutofixSweepLoop }) => {
        timed("autofix-sweep", () => startAutofixSweepLoop());
      })
      .catch((error) => {
        console.error("[autofix] sweep loop did not start:", error instanceof Error ? error.message : error);
      });
  }

  // 长时自主项目战役（campaign）的接续：进程重启后把孤儿战役重新驱动，到点的
  // Provider 中断也在这里续跑（每 60s 扫一次，同一开关族）。
  if (process.env.PI_WEB_DISABLE_SCHEDULER !== "1") {
    void import("@/lib/campaign/runner")
      .then(({ startCampaignSweep }) => {
        timed("campaign-sweep", () => startCampaignSweep());
      })
      .catch((error) => {
        console.error("[campaign] sweep did not start:", error instanceof Error ? error.message : error);
      });
  }

  // 挂机保活：每 15s 写心跳（外部 scripts/pi-supervisor.mjs 据此判假死）、重启后
  // 接续进度、把「待接续/被打断」记进 ~/.pi/agent/keepalive/。进程级崩溃后的拉起
  // 归外部守护脚本（本进程无法重启自己）。与调度同一开关族：测试/e2e 静默整段。
  if (process.env.PI_WEB_DISABLE_KEEPALIVE !== "1" && process.env.PI_WEB_DISABLE_SCHEDULER !== "1") {
    void import("@/lib/keepalive")
      .then(({ startKeepalive }) => {
        timed("keepalive", () => startKeepalive());
      })
      .catch((error) => {
        console.error("[keepalive] could not start:", error instanceof Error ? error.message : error);
      });
  }

  // 无人值守兜底：团队计划久等不批、成员执行失败时，提醒 lead 自己降级/重派/接管
  // （桌面不替 AI 做决定）。默认开，与调度同一开关族；小循环独立于用户的 Scheduled 列表。
  if (process.env.PI_WEB_DISABLE_SCHEDULER !== "1" && process.env.PI_WEB_DISABLE_TEAMS_FALLBACK !== "1") {
    void import("@/lib/agent-teams-unattended-runtime")
      .then(({ startUnattendedSweepLoop }) => {
        timed("unattended-sweep", () => startUnattendedSweepLoop());
      })
      .catch((error) => {
        console.error("[unattended] sweep did not start:", error instanceof Error ? error.message : error);
      });
  }
}
