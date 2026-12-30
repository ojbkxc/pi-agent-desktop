import { listSessionFamilies } from "./session-family";
import { sessionRowTitle } from "./sidebar-session-nodes";
import type { SessionInfo } from "./types";

/** A title/project search is a projection of the visible conversation tree,
 * not an inventory mutation. Match a root, then retain its exact family so
 * hidden workers remain hidden but their running/selection state still counts.
 * Ordinary chats never match their private runtime directory or worktree data. */
export function filterSidebarConversationFamilies(
  sessions: SessionInfo[], query: string, isChat: (session: SessionInfo) => boolean,
): SessionInfo[] {
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\\/g, "/");
  const tokens = normalize(query.trim()).split(/\s+/).filter(Boolean);
  if (!tokens.length) return sessions;

  // Resolve the two conversation categories separately, just like the sidebar.
  // A hidden project worker may have a different checkout; retain its true
  // root family for the running aggregate, but never match worker metadata.
  const chats: SessionInfo[] = [];
  const projects: SessionInfo[] = [];
  for (const session of sessions) (isChat(session) ? chats : projects).push(session);

  const kept = new Set<SessionInfo>();
  const matchFamilies = (group: SessionInfo[], project: boolean) => {
    for (const family of listSessionFamilies(group)) {
      const root = family.root;
      const fields = [sessionRowTitle(root), root.name ?? "", root.firstMessage];
      if (project) fields.push(root.projectRoot || root.cwd, root.cwd, root.worktreeBranch ?? "");
      const haystacks = fields.map(normalize);
      if (!tokens.every(token => haystacks.some(value => value.includes(token)))) continue;
      kept.add(root);
      for (const member of family.subagents) kept.add(member);
    }
  };
  matchFamilies(chats, false);
  matchFamilies(projects, true);
  return sessions.filter(session => kept.has(session));
}
