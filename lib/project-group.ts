import type { SessionInfo } from "./types";

/**
 * A project group is the unit rendered as one row in the sidebar's Projects
 * panel: one project (= one repo + all its worktrees, or one non-git dir) plus
 * the sessions that belong to it, plus the derived signal rows need.
 */
export interface ProjectGroup {
  /** Stable comparison identity from the server, never a display path. */
  projectKey: string;
  /** Representative real root spelling, used for display and navigation. */
  projectRoot: string;
  /** Display name: basename of projectRoot, or the full path for orphans. */
  displayName: string;
  /** Sessions that resolve to this project, in input order. */
  sessions: SessionInfo[];
  /** Most recent `modified` timestamp across the group's sessions, ISO. */
  latestModified: string;
  /** Unread session ids within this group. */
  unreadIds: Set<string>;
  /** Session ids currently running within this group. */
  runningIds: Set<string>;
  /** Current branch refs in this group, with legacy worktreeBranch fallback. */
  branches: string[];
}

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const trimmed = normalized.replace(/\/+$/, "");
  if (!trimmed) return path;
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

/** Choose one actually observed root spelling per server identity.
 * Prefer the exact canonical spelling when present, then a deterministic
 * shorter/lexical spelling. Never use a case-folded key as a filesystem path. */
export function projectRootIndex(sessions: readonly SessionInfo[]) {
  const rootByKey = new Map<string, string>();
  const keyByRoot = new Map<string, string>();
  for (const session of sessions) {
    if (session.workspaceKind === "chat") continue;
    const root = session.projectRoot || session.cwd;
    if (root && session.projectKey) keyByRoot.set(root, session.projectKey);
  }
  // A known cwd alias can identify an older/transient row lacking projectKey.
  for (const session of sessions) {
    if (session.workspaceKind !== "chat" && session.projectKey && session.cwd && !keyByRoot.has(session.cwd)) keyByRoot.set(session.cwd, session.projectKey);
  }
  const keyOf = (session: SessionInfo) => session.projectKey || keyByRoot.get(session.projectRoot || session.cwd) || session.projectRoot || session.cwd;
  for (const session of sessions) {
    if (session.workspaceKind === "chat") continue;
    const root = session.projectRoot || session.cwd;
    if (!root) continue;
    const key = keyOf(session);
    const previous = rootByKey.get(key);
    if (!previous || root === key || (previous !== key
        && (root.length < previous.length || root.length === previous.length && root < previous))) rootByKey.set(key, root);
    keyByRoot.set(root, key);
  }
  // Worktree cwd aliases resolve to their known project, but an actual
  // project's own root wins over another session's cwd alias.
  for (const session of sessions) {
    if (session.workspaceKind !== "chat" && session.cwd && !keyByRoot.has(session.cwd)) keyByRoot.set(session.cwd, keyOf(session));
  }
  const keyFor = (root: string) => keyByRoot.get(root) ?? root;
  const rootFor = (key: string, fallback = key) => rootByKey.get(key) ?? rootByKey.get(keyFor(fallback)) ?? fallback;
  return { keyOf, keyFor, rootFor };
}

/** Resolve a selection to the same project identity as the inventory. An
 * authoritative checkout response can describe a project which has no sessions
 * yet. Its worktree list only applies to the top-level project, not subfolders. */
export function resolveProjectSelection(
  cwd: string,
  identity: ReturnType<typeof projectRootIndex>,
  worktree: {
    forCwd: string;
    projectRoot: string;
    projectKey: string;
    isTopLevel: boolean;
    worktrees: readonly { path: string }[];
  } | null,
): { root: string; key: string } {
  if (worktree && (worktree.forCwd === cwd
    || (worktree.isTopLevel && worktree.worktrees.some((entry) => entry.path === cwd)))) {
    return { root: identity.rootFor(worktree.projectKey, worktree.projectRoot), key: worktree.projectKey };
  }
  const key = identity.keyFor(cwd);
  return { root: identity.rootFor(key, cwd), key };
}

/** Canonicalise presentation only. Session cwd and server identity stay exact. */
export function canonicalProjectSessions(sessions: readonly SessionInfo[]): SessionInfo[] {
  const index = projectRootIndex(sessions);
  return sessions.map((session) => {
    if (session.workspaceKind === "chat") return session;
    const root = session.projectRoot || session.cwd;
    const representative = index.rootFor(index.keyOf(session), root);
    return representative && representative !== root ? { ...session, projectRoot: representative } : session;
  });
}

/**
 * Group sessions by project root. Sessions without `projectRoot` (older records
 * built before the server started filling it) fall back to their cwd and are
 * still grouped, so a single missing field never fragments the list.
 *
 * Groups are sorted by `latestModified` desc so the most recent activity floats
 * to the top, matching the existing `getRecentProjects()` ordering.
 *
 * `runningIds` and `unreadIds` are passed in as Sets so the caller can keep
 * the canonical state (live SSE for running, localStorage for unread) and we
 * just project them per-group. Identity is preserved by reference for O(1)
 * `has()` checks downstream.
 */
export function groupByProject(
  sessions: SessionInfo[],
  options: { runningIds?: Set<string>; unreadIds?: Set<string> } = {},
): ProjectGroup[] {
  const { runningIds, unreadIds } = options;
  const groups = new Map<string, ProjectGroup>();
  const identity = projectRootIndex(sessions);

  for (const session of sessions) {
    if (session.workspaceKind === "chat") continue;
    const key = identity.keyOf(session);
    let group = groups.get(key);
    if (!group) {
      const root = identity.rootFor(key, session.projectRoot || session.cwd);
      group = {
        projectKey: key,
        projectRoot: root,
        displayName: basenameOf(root),
        sessions: [],
        latestModified: session.modified,
        unreadIds: new Set<string>(),
        runningIds: new Set<string>(),
        branches: [],
      };
      groups.set(key, group);
    }
    group.sessions.push(session);
    if (session.modified > group.latestModified) {
      group.latestModified = session.modified;
    }
    if (runningIds?.has(session.id)) group.runningIds.add(session.id);
    if (unreadIds?.has(session.id)) group.unreadIds.add(session.id);
  }

  for (const group of groups.values()) {
    const branchSet = new Set<string>();
    for (const s of group.sessions) {
      const branch = s.branch ?? s.worktreeBranch;
      if (branch) branchSet.add(branch);
    }
    group.branches = [...branchSet].sort();
  }

  return [...groups.values()].sort((a, b) => b.latestModified.localeCompare(a.latestModified));
}


/** Canonical active project choices for the rest of the workbench. Search
 * results are only a sidebar projection, never a change to this inventory.
 * Preserve the same legacy chat-cwd, archive, schedule and pin semantics. */
export function listAvailableProjectRoots(
  sessions: SessionInfo[],
  chatWorkspaceCwd: string | null,
  archivedRoots: ReadonlySet<string>,
  pinnedRoots: ReadonlySet<string>,
): string[] {
  const chatCwds = new Set(sessions.filter((session) => session.workspaceKind === "chat").map((session) => session.cwd));
  if (chatWorkspaceCwd) chatCwds.add(chatWorkspaceCwd);
  const identity = projectRootIndex(sessions);
  const archivedKeys = new Set([...archivedRoots].map(identity.keyFor));
  const pinnedKeys = new Set([...pinnedRoots].map(identity.keyFor));
  const groups = groupByProject(sessions.filter((session) =>
    session.relation?.kind !== "scheduled" && !chatCwds.has(session.cwd),
  )).filter((group) => !archivedKeys.has(group.projectKey));
  return [...groups.filter((group) => pinnedKeys.has(group.projectKey)),
    ...groups.filter((group) => !pinnedKeys.has(group.projectKey))].map((group) => group.projectRoot);
}
