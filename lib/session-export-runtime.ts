import { execFile } from "node:child_process";
import { constants, createWriteStream } from "node:fs";
import { chmod, mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { resolvePiHtmlExportRuntime } from "./pi-sdk-internals";
import { childProcessEnvironment } from "./project-command-env";
import { readSessionHeader, resolveSessionPath } from "./session-reader";
import type { SessionExportPort, SessionExportOutcome } from "./session-export";

const execFileAsync = promisify(execFile);
type FileVersion = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
function sameFileVersion(a: FileVersion, b: FileVersion): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// No shell, provider, project extension or AgentSession startup is requested.
// Prefer the upstream export helper in a separate bounded process, avoiding
// ordinary CLI bootstrap/cleanup where available. Bundled packages need their
// own CLI, which owns the same exporter. Always give it a private input file.
async function renderHtml(input: string, output: string): Promise<void> {
  const runtime = resolvePiHtmlExportRuntime();
  if (!runtime) throw new Error("HTML exporter unavailable");
  const args = runtime.kind === "module"
    ? ["--input-type=module", "--eval",
      "const { exportFromFile } = await import(process.argv[1]); await exportFromFile(process.argv[2], process.argv[3]);",
      runtime.url, input, output]
    : [runtime.path, "--export", input, output];
  await execFileAsync(process.execPath, args, {
    cwd: process.cwd(),
    timeout: 30_000,
    env: childProcessEnvironment({ PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" }),
    maxBuffer: 1024 * 1024,
  });
}

export const sessionExportPort: SessionExportPort = {
  async renderSavedSession(sessionId): Promise<SessionExportOutcome> {
    const path = await resolveSessionPath(sessionId);
    if (!path) return { status: "not_found" };
    // Only the application's registered/catalogued paths may enter this route.
    // Preserve its support for linked/external registered sessions, but never
    // accept a cached path whose actual header names another session.
    const initial = await stat(path, { bigint: true }).catch(() => null);
    if (!initial?.isFile()) return { status: "not_found" };
    const header = readSessionHeader(path);
    if (!header || header.id !== sessionId) return { status: "not_found" };
    const source = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let temp: string | undefined;
    try {
      const opened = await source.stat({ bigint: true });
      if (!opened.isFile() || !sameFileVersion(initial, opened)) return { status: "source_changed" };
      temp = await mkdtemp(join(tmpdir(), "pi-web-export-"));
      // mkdtemp is 0700 on POSIX. Keep both the transcript and generated HTML
      // private even when the user's source file permits wider reads.
      await chmod(temp, 0o700);
      const snapshot = join(temp, "session.jsonl");
      const output = join(temp, "session.html");
      await pipeline(source.createReadStream({ autoClose: false }), createWriteStream(snapshot, { flags: "wx", mode: 0o600 }));
      const after = await source.stat({ bigint: true });
      const current = await stat(path, { bigint: true }).catch(() => null);
      if (!current || !sameFileVersion(opened, after) || !sameFileVersion(opened, current)) {
        return { status: "source_changed" };
      }
      if (readSessionHeader(snapshot)?.id !== sessionId) return { status: "source_changed" };
      // SDK parsing, newline repair, and migration all take place on snapshot.
      await renderHtml(snapshot, output);
      const html = await readFile(output, "utf8");
      return { status: "exported", html, fileName: `pi-session-${basename(path, ".jsonl")}.html` };
    } finally {
      try { await source.close(); }
      finally { if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
    }
  },
};
