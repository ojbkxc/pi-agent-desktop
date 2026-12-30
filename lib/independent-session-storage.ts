import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { defaultAgentDir } from "./agent-dir";
import { isIndependentDevelopment } from "./edition-mode";

/** Compatible edition intentionally retains SDK linked-session behavior. */
export function independentSessionStorageEnabled(): boolean {
  return isIndependentDevelopment();
}

function independentRoot(): { root: string; sessions: string } | null {
  const root = process.env.PI_INDEPENDENT_DATA_ROOT;
  if (!root || !isAbsolute(root) || resolve(root) !== root) return null;
  const home = join(root, "home");
  const agent = join(home, ".pi", "agent");
  if (process.env.PI_AGENT_HOME !== home || resolve(defaultAgentDir()) !== agent) return null;
  return { root, sessions: join(agent, "sessions") };
}

/** Application-owned catalogue paths only. Reject redirects within the
 * dedicated profile; this does not sandbox explicitly opened user projects
 * or adversarial same-user filesystem mutations between check and use. */
export function isIndependentSessionStoragePath(
  path: string,
  { directory = false, allowMissing = false }: { directory?: boolean; allowMissing?: boolean } = {},
): boolean {
  if (!independentSessionStorageEnabled()) return true;
  const scope = independentRoot();
  if (!scope || !path) return false;
  const candidate = resolve(path);
  const rel = relative(scope.sessions, candidate);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
  const pieces = rel ? rel.split(sep) : [];
  // SDK session layout: sessions/<project>/<transcript>.jsonl.
  if (directory ? pieces.length > 1 : pieces.length !== 2 || !pieces[1].endsWith(".jsonl")) return false;
  const ancestors = [scope.root, join(scope.root, "home"), join(scope.root, "home", ".pi"), join(scope.root, "home", ".pi", "agent"), scope.sessions];
  if (pieces.length) ancestors.push(join(scope.sessions, pieces[0]));
  if (!directory) ancestors.push(candidate);
  for (let i = 0; i < ancestors.length; i++) {
    const last = i === ancestors.length - 1;
    try {
      const entry = lstatSync(ancestors[i]);
      if (entry.isSymbolicLink()) return false;
      if (last && !directory) {
        if (!entry.isFile() || entry.nlink !== 1) return false;
      } else if (!entry.isDirectory()) return false;
    } catch (error) {
      // A registered session may not yet have flushed its first message.
      // Only descendants of the already verified sessions root can be absent.
      if (allowMissing && i >= 5 && (error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
  }
  return true;
}

/** Typed refusal for direct server-side SDK admission; stable mode is a no-op. */
export function assertIndependentSessionStoragePath(
  path: string,
  options: { directory?: boolean; allowMissing?: boolean; status?: 404 | 409 } = {},
): void {
  if (!isIndependentSessionStoragePath(path, options)) {
    throw Object.assign(new Error("Independent session storage ownership could not be verified"), { status: options.status ?? 404, code: "independent_storage_unverified" });
  }
}

/** The app's implicit chat workspaces are private profile storage too; they
 * are distinct from a project folder the user explicitly chooses. */
export function assertIndependentChatWorkspacePath(path: string): void {
  if (!independentSessionStorageEnabled()) return;
  const scope = independentRoot();
  const refuse = () => { throw Object.assign(new Error("Independent session storage ownership could not be verified"), { status: 409, code: "independent_storage_unverified" }); };
  if (!scope || !isIndependentSessionStoragePath(scope.sessions, { directory: true })) return refuse();
  const agent = join(scope.root, "home", ".pi", "agent");
  const relativePath = relative(agent, resolve(path));
  const parts = relativePath.split(sep);
  if (!(parts[0] === "chats" && parts.length <= 2 || parts[0] === "chat-workspace" && parts.length === 1)) return refuse();
  for (let i = 0; i < parts.length; i++) {
    try {
      const entry = lstatSync(join(agent, ...parts.slice(0, i + 1)));
      if (!entry.isDirectory() || entry.isSymbolicLink()) return refuse();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}
