// Adapted from Opensky's app/headless/capture.js and app/linux.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// One subprocess runner for capture and input helpers. Always an argv array
// (never a shell string), always the sanitized child environment, and never
// the child's stderr or environment in an error message.

import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { buildChildEnvironment } from "./env";

export type ExecOutput = Buffer | string;

export type Exec = (
  file: string,
  args: readonly string[],
  input?: string | Buffer,
  signal?: AbortSignal,
) => Promise<ExecOutput>;

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface ExecOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  maxBuffer?: number;
  /** Injected spawn implementation (tests); defaults to node:child_process.spawn. */
  spawn?: SpawnFn;
}

const FAILED = "failed. Check your desktop session and permissions.";

/** Map a spawn error without echoing stderr, argv or the environment. */
export function mapExecError(file: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  if (code === "ENOENT") return Error(`Install ${file} to use this command.`);
  return Error(`${file} ${FAILED}`);
}

export function createExec(options: ExecOptions = {}): Exec {
  const platform = options.platform ?? process.platform;
  const environment = buildChildEnvironment(options.env ?? process.env, platform);
  const timeoutMs = options.timeoutMs ?? 15000;
  const maxBuffer = options.maxBuffer ?? 64 * 1024 * 1024;
  const spawn: SpawnFn = options.spawn ?? (nodeSpawn as unknown as SpawnFn);

  return (file, args, input, signal) =>
    new Promise<ExecOutput>((resolve, reject) => {
      if (signal?.aborted) {
        reject(Error("Cancelled"));
        return;
      }

      let child: ChildProcess;
      try {
        child = spawn(file, [...args], {
          env: environment,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        reject(mapExecError(file, error));
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      let timedOut = false;
      let overflowed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const settle = (error: Error | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(Buffer.concat(chunks));
      };
      const kill = () => {
        try {
          child.kill();
        } catch {
          // The helper may already be gone.
        }
      };
      const onAbort = () => {
        kill();
      };

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          kill();
        }, timeoutMs);
        timer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > maxBuffer) {
          overflowed = true;
          kill();
          return;
        }
        chunks.push(buffer);
      });
      // Drain stderr without keeping it: error messages never include it.
      child.stderr?.resume?.();
      child.stdin?.on("error", () => {});
      if (input === undefined) child.stdin?.end();
      else child.stdin?.end(input);

      child.once("error", (error: NodeJS.ErrnoException) => {
        settle(mapExecError(file, error));
      });
      child.once("close", (code: number | null) => {
        if (signal?.aborted) return settle(Error("Cancelled"));
        if (timedOut || overflowed || code !== 0) return settle(Error(`${file} ${FAILED}`));
        settle(null);
      });
    });
}
