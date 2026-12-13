import { normalizeFilePathSlashes } from "./file-paths.ts";
import { getProjectDisplayName } from "./project-display.ts";

export interface CheckoutSnapshot {
  forCwd: string;
  projectRoot: string;
  isGit: boolean;
  currentWorktreePath: string | null;
  worktrees: readonly { path: string; branch: string | null }[];
}

function pathKey(path: string): string {
  const normalized = normalizeFilePathSlashes(path).replace(/\/+$/, "") || "/";
  return /^[a-z]:\//i.test(normalized) || normalized.startsWith("//")
    || /^[a-z]:$/i.test(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

export function chatWorkspaceHeader(
  cwd: string,
  sessionProjectRoot: string | undefined,
  projectRoots: readonly string[],
  availability: "available" | "unknown" | "missing" | "not-directory" | "unreadable" | null,
  snapshot: CheckoutSnapshot | null,
) {
  const cwdKey = pathKey(cwd);
  const cwdWasInspected = snapshot !== null && pathKey(snapshot.forCwd) === cwdKey;
  const root = sessionProjectRoot ?? (cwdWasInspected ? snapshot.projectRoot : cwd);
  const projectLabel = getProjectDisplayName(
    root,
    [...new Map([root, ...projectRoots].map((path) => [pathKey(path), path])).values()],
  );
  if (availability && availability !== "available" && availability !== "unknown") {
    return { projectLabel, branchState: "unavailable" } as const;
  }

  // Sidebar selection can move within a project without changing the cwd of
  // an open chat. Only use a checkout that contains the chat's actual cwd.
  if (snapshot?.isGit && (cwdWasInspected || pathKey(snapshot.projectRoot) === pathKey(root))) {
    const canonical = cwdWasInspected && snapshot.currentWorktreePath;
    const exact = snapshot.worktrees.find(({ path }) => pathKey(path) === pathKey(canonical || cwd));
    const nested = cwdWasInspected && !canonical ? snapshot.worktrees.reduce<typeof exact>((nearest, current) => {
      const key = pathKey(current.path);
      return cwdKey.startsWith(key === "/" ? key : `${key}/`) && (!nearest || key.length > pathKey(nearest.path).length)
        ? current : nearest;
    }, undefined) : undefined;
    const checkout = exact ?? nested;
    if (checkout) {
      return checkout.branch
        ? { projectLabel, branchState: "branch", branch: checkout.branch } as const
        : { projectLabel, branchState: "detached" } as const;
    }
  }
  return { projectLabel, branchState: "unknown" } as const;
}
