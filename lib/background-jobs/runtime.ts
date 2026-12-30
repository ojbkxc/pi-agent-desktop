/**
 * 后台 job 的**运行时**：真正启动子进程、收集输出、结束通知。
 *
 * 与 SDK 前台 bash 的差异只在「等不等」：这里 `execute` 立刻返回，进程在后台跑完
 * 再把结果作为**新事件**投回会话（`sendCustomMessage({triggerTurn:true})`）。
 *
 * 三条实现纪律：
 * 1. **进程组**：Unix `detached: true` + `process.kill(-pid)` 杀整组；Windows
 *    `taskkill /T /F` 连子孙。SDK 前台 bash 同策略——只杀 shell 会让 `node` 变孤儿。
 * 2. **不挂在 stdio 上等**：子进程的 stdout/stderr 被 `data` 监听并写文件，
 *    不能 `await` 一个「管道关闭」的 promise——后台守护进程持有管道时那就永远不结束
 *    （SDK 注释里的 #11613 正是这个坑）。这里只等 `exit` 事件。
 * 3. **通知只在终态发一次**：`notifyOnTerminal` 由结束路径统一调用；stop 与超时
 *    也走同一条路，避免「stop 后还收到一条 completed」。
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { childProcessEnvironment } from "../project-command-env";
import { defaultAgentDir } from "../agent-dir";
import { resolveJobShell, SHELL_COMMAND_ENV_VAR, type JobShell, type JobShellResolution } from "./shell";
import {
  appendOutput,
  createOutputFile,
  forgetOutputBytes,
  isJobId,
  jobRecordPath,
  jobOutputPath,
  jobsDir,
  newJobId,
  pruneJobs,
  readJob,
  readOutput,
  writeJob,
  writeInitialJob,
  validateJobLaunchIntent,
} from "./store";
import {
  BACKGROUND_JOB_TAIL_CHARS,
  BACKGROUND_JOB_MAX_ERROR_CHARS,
  BACKGROUND_JOB_MAX_SIGNAL_CHARS,
  backgroundJobNotificationText,
  clampTimeoutSec,
  jobTail,
  statusFromExit,
  type BackgroundJob,
} from "./types";

/** 活跃句柄：只在本进程内有效，重启后消失（落盘记录由 settleOrphanedJobs 结算）。 */
interface ActiveJob {
  child: ChildProcess;
  timer: ReturnType<typeof setTimeout> | null;
  /** 谁先决议终态谁赢：stop / 超时 / 进程退出三路并发。 */
  settled: boolean;
  outputTruncated: boolean;
  /** 结束时用于通知的会话 id（构造时固定，避免记录被改写后发错人）。 */
  sessionId: string;
  /**
   * 子进程 pid 的内存副本。**不能只依赖落盘记录里的 pid**：`finish()` 里如果
   * `readJob()` 失败（记录损坏/被并发清理），落盘那份读不到，而停止/超时仍必须
   * 能杀进程——否则进程变孤儿，且句柄已被删除，之后 stop 永远返回 null。
   */
  pid?: number;
  /** New entries pin their profile across callbacks; old hot-reload entries may omit it. */
  agentDir?: string;
  launchUnconfirmed?: boolean;
  /** Immutable launch identity and latest locally observed receipt. */
  receipt?: Readonly<BackgroundJob>;
  pendingTermination?: { status: BackgroundJob["status"]; details: FinishDetails };
  killTree?: (pid: number) => void;
  notifyTerminal?: (job: BackgroundJob) => void;
}

// globalThis：Next.js 热重载会重建模块作用域，模块级 Map 会丢句柄——
// 丢掉的句柄意味着 stop 找不到进程、进程变成孤儿。与 rpc-manager 的 registry 同理。
declare global {
  var __piBackgroundJobs: Map<string, ActiveJob> | undefined;
}

function activeJobs(): Map<string, ActiveJob> {
  if (!globalThis.__piBackgroundJobs) globalThis.__piBackgroundJobs = new Map();
  return globalThis.__piBackgroundJobs;
}

export interface StartJobRequest {
  sessionId: string;
  toolCallId: string;
  command: string;
  cwd: string;
  label: string;
  timeoutSec?: number;
}

export interface StartJobResult {
  job: BackgroundJob;
}

export class BackgroundJobError extends Error {
  readonly code: "validation" | "spawn";
  constructor(code: "validation" | "spawn", message: string) {
    super(message);
    this.name = "BackgroundJobError";
    this.code = code;
  }
}

/**
 * 降级提示只打一次：每启动一个 job 就刷一行 warn，会把真正的报错淹掉。
 * 用 globalThis 记住，热重载重建模块作用域后也不会重来。
 */
declare global {
  var __piBackgroundJobShellWarned: boolean | undefined;
}

function warnShellFallbackOnce(reason: string): void {
  if (globalThis.__piBackgroundJobShellWarned) return;
  globalThis.__piBackgroundJobShellWarned = true;
  console.warn(`[pi-web] 后台任务没有找到 bash，已退回平台默认 shell：${reason}`);
}

/** 杀整个进程树。Unix 杀进程组；Windows 用 taskkill /T。忽略「已退出」的错误。 */
export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      // 必须监听 error：taskkill 不存在（ENOENT）或参数异常时，spawn 会发异步
      // 'error' 事件；没有监听器就是一个 unhandled 'error'，Node 下直接崩掉整个服务。
      killer.on("error", (error) => {
        console.error(
          `[pi-web] taskkill 启动失败，无法结束进程树 ${pid}:`,
          error instanceof Error ? error.message : error,
        );
      });
    } catch {
      // spawn 同步抛（极少见）；此时确实没有别的办法，记录一条便于排查。
      console.error(`[pi-web] 无法启动 taskkill，进程树 ${pid} 可能仍在运行`);
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try { process.kill(pid, "SIGTERM"); } catch { /* 已退出 */ }
  }
}

/**
 * 把 `resolveJobShell()` 的结果展开成 spawn 的实参与环境。
 *
 * pi 1.8 起 Windows 上 Git Bash 等 `bash.exe` 用 `commandTransport: "env"`：
 * `args` 里自带一段 runner，命令必须放进 `SHELL_COMMAND_ENV_VAR`
 * （`PI_BASH_COMMAND`）才会被 eval；照旧把命令拼到 `args` 会让 runner 报
 * "the command was not passed in PI_BASH_COMMAND"，job 起来即失败。
 * `argv`/`stdin` 保持原行为（命令拼在 `args` 末尾；`stdin` 另写管道）。
 * 环境一律经 `childProcessEnvironment()` 剥离宿主运行时变量。
 */
export function jobSpawnSpec(shell: JobShell, command: string): { args: string[]; env: NodeJS.ProcessEnv } {
  if (shell.commandTransport === "env") {
    return {
      args: [...shell.args],
      env: childProcessEnvironment({ [SHELL_COMMAND_ENV_VAR]: command }),
    };
  }
  return { args: [...shell.args, command], env: childProcessEnvironment() };
}

/** Narrow launch seam for deterministic local fixtures. Production uses the
 * real shell resolver, spawn and durable record writer, not caller options. */
export interface BackgroundJobLaunchPort {
  makeId?: () => string;
  resolveShell?: () => JobShellResolution;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  persistPid?: (job: BackgroundJob, agentDir: string) => void;
  killTree?: (pid: number) => void;
  notifyTerminal?: (job: BackgroundJob) => void;
}

export function startBackgroundJob(request: StartJobRequest, port: BackgroundJobLaunchPort = {}): StartJobResult {
  const command = request.command?.trim();
  if (!command) throw new BackgroundJobError("validation", "command must not be empty");
  if (!request.cwd || !existsSync(request.cwd)) {
    throw new BackgroundJobError("validation", `Working directory does not exist: ${request.cwd}`);
  }
  const timeoutSec = clampTimeoutSec(request.timeoutSec);
  const id = (port.makeId ?? newJobId)();
  if (activeJobs().has(id)) throw new BackgroundJobError("validation", "Background job ID is already active");
  const agentDir = resolve(defaultAgentDir());
  const outputPath = jobOutputPath(id, agentDir);
  const intent: BackgroundJob = {
    version: 1,
    id,
    sessionId: request.sessionId,
    toolCallId: request.toolCallId,
    command,
    cwd: request.cwd,
    label: request.label || command.slice(0, 80),
    status: "running",
    startedAt: new Date().toISOString(),
    outputPath,
    outputTruncated: false,
    timeoutSec,
    launchUnconfirmed: true,
    error: "Launch intent persisted; child ownership is not yet confirmed. Do not retry automatically.",
  };
  try {
    validateJobLaunchIntent(intent);
  } catch (error) {
    throw new BackgroundJobError("validation", error instanceof Error ? error.message : String(error));
  }
  const shell = (port.resolveShell ?? resolveJobShell)();
  if (shell.degraded) warnShellFallbackOnce(shell.reason ?? "no bash shell");
  const spawnSpec = jobSpawnSpec(shell, command);
  let outputCreated = false;
  let intentCreated = false;
  const cleanUnlaunched = () => {
    if (intentCreated) try { unlinkSync(jobRecordPath(id, agentDir)); } catch { /* retain unresolved intent */ }
    if (outputCreated) try { unlinkSync(outputPath); } catch { /* best effort */ }
    forgetOutputBytes(id);
  };

  // No child may start before both its output and durable identity exist.
  try {
    createOutputFile(id, agentDir);
    outputCreated = true;
    writeInitialJob(intent, agentDir);
    intentCreated = true;
  } catch {
    cleanUnlaunched();
    throw new BackgroundJobError("spawn", "Background job was not launched: could not persist its initial record");
  }

  let child: ChildProcess;
  try {
    child = (port.spawn ?? spawn)(shell.shell, spawnSpec.args, {
      cwd: request.cwd,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: spawnSpec.env,
    });
  } catch (error) {
    cleanUnlaunched();
    throw new BackgroundJobError("spawn", error instanceof Error ? error.message : String(error));
  }

  // Ownership exists immediately after spawn, before the PID receipt write.
  // If that write fails, maintain the stoppable handle and durable intent;
  // throwing a generic start failure would invite duplicate execution.
  const entry: ActiveJob = {
    child,
    timer: null,
    settled: false,
    outputTruncated: false,
    sessionId: request.sessionId,
    agentDir,
    launchUnconfirmed: true,
    receipt: Object.freeze({ ...intent }),
    ...(typeof child.pid === "number" && Number.isSafeInteger(child.pid) && child.pid > 0 ? { pid: child.pid } : {}),
    ...(port.killTree ? { killTree: port.killTree } : {}),
    ...(port.notifyTerminal ? { notifyTerminal: port.notifyTerminal } : {}),
  };
  activeJobs().set(id, entry);

  const onData = (chunk: Buffer): void => {
    if (appendOutput(id, chunk.toString("utf8"), agentDir)) entry.outputTruncated = true;
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.on("error", (error) => {
    if (entry.settled) return;
    // An error of an already-launched child is not proof of exit when
    // ownership persistence is uncertain. Keep the handle until exit.
    if (entry.pid !== undefined && (entry.launchUnconfirmed || !hasMatchingDurableReceipt(id, entry))) {
      console.error(`[pi-web] Background job ${id} reported an error while launch ownership is unconfirmed`);
      return;
    }
    finish(id, "failed", { exitCode: null, signal: null, error: error.message }, true);
  });
  child.once("exit", (exitCode, signal) => {
    const settle = () => finish(id, statusFromExit(exitCode, signal), { exitCode, signal }, true);
    const onClose = () => settle();
    const grace = setTimeout(() => {
      child.off("close", onClose);
      settle();
    }, 250);
    grace.unref?.();
    child.once("close", () => {
      clearTimeout(grace);
      onClose();
    });
  });

  let job = intent;
  if (entry.pid !== undefined) {
    const confirmed: BackgroundJob = { ...intent, pid: entry.pid };
    delete confirmed.launchUnconfirmed;
    delete confirmed.error;
    try {
      (port.persistPid ?? writeJob)(confirmed, agentDir);
      job = confirmed;
      entry.launchUnconfirmed = false;
    } catch {
      // The launch actually happened: report uncertainty, not a failed start.
      // The initial persisted receipt remains explicitly unresolved after restart.
      job = { ...intent, error: "Child launched; durable PID update failed. It remains tracked in this process. Do not retry." };
      console.error(`[pi-web] Background job ${id} launched but durable PID update failed`);
    }
  }
  if (shell.commandTransport === "stdin" && child.stdin) {
    child.stdin.on("error", () => { /* wait for exit */ });
    try {
      child.stdin.end(`${command}\n`);
    } catch {
      // This child is already launched and tracked, so an ambiguous stdin
      // transport failure is not a retryable start failure.
      job = { ...job, error: "Child was launched, but stdin delivery could not be confirmed. Do not retry." };
      if (!entry.launchUnconfirmed) {
        try { writeJob(job, agentDir); } catch { /* retain the durable PID receipt */ }
      }
    }
  }
  if (timeoutSec > 0) {
    entry.timer = setTimeout(() => {
      finish(id, "timedout", { exitCode: null, signal: null, error: `超时（${timeoutSec}s）` });
    }, timeoutSec * 1000);
    entry.timer.unref?.();
  }

  entry.receipt = Object.freeze({ ...job });
  return { job };
}

/** A UUID alone does not prove that a replacement on disk belongs to
 * the child we launched. Keep the immutable admission facts pinned. */
function matchesLaunchReceipt(current: BackgroundJob, entry: ActiveJob): boolean {
  const receipt = entry.receipt;
  if (!receipt) return true; // an older hot-reload entry
  return current.status === "running"
    && current.id === receipt.id
    && current.sessionId === receipt.sessionId
    && current.toolCallId === receipt.toolCallId
    && current.startedAt === receipt.startedAt
    && current.cwd === receipt.cwd
    && current.command === receipt.command
    && current.label === receipt.label
    && current.outputPath === receipt.outputPath
    && current.timeoutSec === receipt.timeoutSec
    && current.pid === receipt.pid
    && current.launchUnconfirmed === receipt.launchUnconfirmed;
}

function hasMatchingDurableReceipt(id: string, entry: ActiveJob): boolean {
  const durable = readJob(id, entry.agentDir);
  return durable !== null && matchesLaunchReceipt(durable, entry);
}

function activeEntryForProfile(id: string, agentDir: string): ActiveJob | undefined {
  const entry = activeJobs().get(id);
  return entry && (!entry.agentDir || resolve(entry.agentDir) === resolve(agentDir)) ? entry : undefined;
}

/** Read-only process evidence, never written back as durable proof. */
export function observeBackgroundJob(id: string, durable: BackgroundJob | null, agentDir = defaultAgentDir()): BackgroundJob | null {
  const entry = activeEntryForProfile(id, agentDir);
  if (!entry) {
    if (!durable || durable.status !== "running") return durable;
    // A record surviving a restart (or belonging to a different server)
    // is not a child handle. Even a live/reused PID cannot authorize stop,
    // prove command execution or imply a confirmed running state.
    const uncertain: BackgroundJob = {
      ...durable,
      launchUnconfirmed: true,
      error: "There is no local process handle for this running record; process ownership and completion are unconfirmed. Do not restart this job. Check the same job ID."
        + (durable.launchUnconfirmed && durable.error ? ` Previous receipt: ${durable.error.slice(0, BACKGROUND_JOB_MAX_ERROR_CHARS)}` : ""),
    };
    delete uncertain.pid;
    delete uncertain.exitCode;
    delete uncertain.finishedAt;
    delete uncertain.signal;
    return uncertain;
  }
  if (!entry.receipt) return durable; // older in-process hot-reload handle
  if (durable && matchesLaunchReceipt(durable, entry) && !entry.pendingTermination) return durable;
  const uncertain: BackgroundJob = {
    ...entry.receipt,
    status: "running",
    launchUnconfirmed: true,
    error: entry.pendingTermination && durable && matchesLaunchReceipt(durable, entry)
      ? "Stop requested; exit has not been confirmed. Do not restart this job. Check the same job ID."
      : "Active process handle retained; its durable job receipt is missing, damaged or mismatched. Do not restart this job. Check the same job ID.",
    outputTruncated: entry.outputTruncated,
  };
  delete uncertain.pid;
  return uncertain;
}

export function activeBackgroundJobIds(agentDir = defaultAgentDir()): string[] {
  return [...activeJobs().keys()].filter((id) => activeEntryForProfile(id, agentDir) !== undefined);
}

interface FinishDetails {
  exitCode: number | null;
  signal: string | null;
  error?: string;
}

/**
 * 终态收敛 + 通知。三路（exit / timeout / stop）都可能先到，先到者赢；
 * 后到者只看不改。终态消息**总是**写盘后发一条，且只发一条。
 */
function finish(id: string, status: BackgroundJob["status"], details: FinishDetails, observedExit = false): void {
  const entry = activeJobs().get(id);
  if (!entry || entry.settled) return;
  // Unconfirmed launch custody must not be discarded just because a stop
  // signal was requested. Preserve its map entry until an observed exit.
  const custodyUnconfirmed = entry.launchUnconfirmed || (entry.receipt && !hasMatchingDurableReceipt(id, entry));
  if (custodyUnconfirmed && !observedExit) {
    if (!entry.pendingTermination && (status === "timedout" || status === "stopped")) {
      entry.launchUnconfirmed = true;
      entry.pendingTermination = { status, details };
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.pid !== undefined) (entry.killTree ?? killProcessTree)(entry.pid);
    }
    return;
  }
  const pending = entry.pendingTermination;
  if (pending) ({ status, details } = pending);
  entry.settled = true;
  if (entry.timer) clearTimeout(entry.timer);
  activeJobs().delete(id);

  // 超时与 stop 要真的把进程杀掉，不能只改状态。
  //
  // 这件事必须发生在读盘**之前**：读盘可能失败（记录损坏、被并发清理），
  // 失败就 return 的话进程会继续跑，而 settled 已置位、句柄已删，
  // 之后 stopBackgroundJob 永远返回 null —— 进程永久孤儿。
  // pid 优先取内存副本（entry.pid），不依赖落盘记录。
  const pid = entry.pid;
  if (!pending && (status === "timedout" || status === "stopped") && pid !== undefined) {
    (entry.killTree ?? killProcessTree)(pid);
  }

  let current: BackgroundJob;
  try {
    current = readJob(id, entry.agentDir) ?? (() => { throw new Error(`job ${id} record missing`); })();
    if (!matchesLaunchReceipt(current, entry)) throw new Error(`job ${id} launch receipt mismatch`);
  } catch (error) {
    console.error("[pi-web] 后台 job 记录读取失败:", error instanceof Error ? error.message : error);
    forgetOutputBytes(id);
    return;
  }

  const finishedAt = new Date().toISOString();
  const done: BackgroundJob = {
    ...current,
    status,
    finishedAt,
    exitCode: details.exitCode,
    signal: details.signal === null ? null : details.signal.slice(0, BACKGROUND_JOB_MAX_SIGNAL_CHARS),
    outputTruncated: entry.outputTruncated,
    sessionId: entry.sessionId,
  };
  if (current.launchUnconfirmed) delete done.error;
  delete done.launchUnconfirmed;
  if (details.error) done.error = details.error.slice(0, BACKGROUND_JOB_MAX_ERROR_CHARS);
  try {
    done.tail = jobTail(readOutput(id, entry.agentDir), BACKGROUND_JOB_TAIL_CHARS);
  } catch {
    done.tail = "";
  }
  let persisted = false;
  try {
    writeJob(done, entry.agentDir);
    persisted = true;
  } catch (error) {
    console.error("[pi-web] 后台 job 结果写盘失败:", error instanceof Error ? error.message : error);
  }
  forgetOutputBytes(id);
  // For an unconfirmed launch, a failed terminal commit must not be reported
  // as a durable resolution. Preserve the intent for manual reconciliation.
  if (!persisted) return;
  if (entry.notifyTerminal) entry.notifyTerminal(done);
  else void notifyJobDone(done);
  try { pruneJobs(entry.agentDir, undefined, new Set(activeBackgroundJobIds(entry.agentDir))); } catch { /* 保留策略失败不影响本次 */ }
}

/**
 * 把结果投回发起它的会话。投递失败只记日志——job 本身已经结束，
 * 结果在 `jobs/<id>.json` 与 `.log` 里，用户仍能查到。
 */
async function notifyJobDone(job: BackgroundJob): Promise<void> {
  try {
    const { getRpcSession, startRpcSession } = await import("../rpc-manager");
    let wrapper = getRpcSession(job.sessionId);
    if (!wrapper?.isAlive()) {
      const { resolveSessionPath } = await import("../session-reader");
      const filePath = await resolveSessionPath(job.sessionId);
      if (!filePath) {
        console.warn(`[pi-web] 后台 job ${job.id} 完成，但发起会话已找不到`);
        return;
      }
      wrapper = (await startRpcSession(job.sessionId, filePath, undefined, {})).session;
    }
    await wrapper.waitUntilReady();
    // 会话正在跑时 followUp 只会排队到本轮结束；这不是错误路径——
    // 排队正是我们要的（结束后立刻续跑），所以不必像 subagent 那样轮询等待。
    await wrapper.inner.sendCustomMessage({
      customType: "pi-web:background-job",
      content: backgroundJobNotificationText(job),
      display: true,
      details: { kind: "pi-web-background-job", jobId: job.id, status: job.status, command: job.command, outputPath: job.outputPath },
    }, { deliverAs: "followUp", triggerTurn: true });
  } catch (error) {
    console.error("[pi-web] 后台 job 完成通知投递失败:", error instanceof Error ? error.message : error);
  }
}

/**
 * 主动停止一个 job。**只有真的从活跃态停掉才算成功**：已结束（无论什么终态）或不存在
 * 一律返回 null——调用方（工具、路由）据此报「没有正在跑的任务」，而不是拿一条早就
 * completed 的记录谎称「已停止」。
 */
export function stopBackgroundJob(id: string): BackgroundJob | null {
  if (!isJobId(id)) return null;
  const entry = activeEntryForProfile(id, defaultAgentDir());
  if (!entry) return null;
  finish(id, "stopped", { exitCode: null, signal: null, error: "用户停止" });
  try {
    const job = readJob(id, entry.agentDir);
    return !activeJobs().has(id) && job?.status === "stopped" ? job : null;
  } catch {
    return null;
  }
}

/** 本进程内是否还持有该 job 的句柄。 */
export function isJobActive(id: string): boolean {
  return activeEntryForProfile(id, defaultAgentDir()) !== undefined;
}

/** 启动时清理：上次进程带着 job 一起死了，落盘的 running 要结算成 interrupted。 */
export function ensureJobsDir(): void {
  mkdirSync(jobsDir(), { recursive: true });
}

/** 测试/重启清理用：把所有活跃 job 杀掉并清空内存表。 */
export function stopAllBackgroundJobs(): void {
  for (const id of [...activeJobs().keys()]) {
    // finish 的 stopped 分支会调 killProcessTree；先到者赢，已结算的不会再动。
    finish(id, "stopped", { exitCode: null, signal: null, error: "服务关闭" });
  }
}

export { jobOutputPath, jobsDir };