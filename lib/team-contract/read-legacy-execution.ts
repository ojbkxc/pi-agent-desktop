/** Server-only, bounded, non-mutating reader for one team's metadata.
 * Do not import the live host, mailbox, session, acceptance or runtime readers.
 */
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sanitizeTeamName, teamsRootDir } from "../agent-teams-swimlane-store";
import { isValidTicketId } from "../agent-teams-assignments";
import { parseTicket } from "../team-engine/teamTickets";
import { parseTeamPlanRecord } from "../team-engine/teamPlan";
import { projectLegacyTeamEvidence, type LegacyDispatchEvidence } from "./legacy-projection";
import { TeamExecutionContractError, type TeamExecutionSnapshotV1 } from "./worker-projection";

// Refuse oversized/corrupt snapshots instead of silently dropping evidence.
const MAX_DIRECTORY_ENTRIES = 2048;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const DISPATCH_SUFFIX = ".dispatch.json";
const ENOENT = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const invalid = () => new TeamExecutionContractError("Team metadata is incomplete or inconsistent");

type Fingerprint = string;
function fingerprint(stat: BigIntStats): Fingerprint {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function obj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function id(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}
function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Missing individual unrequired files are normal. A symlink, nonregular file,
 * hard link, or size/race violation is evidence unavailable, not missing. */
export class SnapshotReader {
  private readonly checks = new Map<string, Fingerprint | null>();
  private bytes = 0;
  private async inspect(path: string, directory: boolean): Promise<BigIntStats | null> {
    let stat: BigIntStats;
    try {
      stat = await lstat(path, { bigint: true });
    } catch (error) {
      if (ENOENT(error)) return null;
      throw error;
    }
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== BigInt(1))) throw invalid();
    // Parent directory swaps/links must not redirect a metadata open outside
    // the canonical root. We check entry identity again on the opened handle.
    if (await realpath(directory ? path : dirname(path)) !== (directory ? path : dirname(path))) throw invalid();
    return stat;
  }
  async directory(path: string): Promise<boolean> {
    const stat = await this.inspect(path, true);
    this.checks.set(path, stat ? fingerprint(stat) : null);
    return stat !== null;
  }
  async file(path: string): Promise<string | null> {
    const before = await this.inspect(path, false);
    this.checks.set(path, before ? fingerprint(before) : null);
    if (!before) return null;
    if (before.size > BigInt(MAX_FILE_BYTES) || this.bytes + Number(before.size) > MAX_SNAPSHOT_BYTES) throw invalid();
    // O_NOFOLLOW is supported on POSIX. Elsewhere the lstat + handle identity
    // checks also reject links observed before opening or replaced entries.
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== BigInt(1) || fingerprint(opened) !== fingerprint(before)) throw invalid();
      const buffer = Buffer.alloc(Number(opened.size));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) throw invalid();
        offset += bytesRead;
      }
      if (fingerprint(await handle.stat({ bigint: true })) !== fingerprint(opened)) throw invalid();
      this.bytes += buffer.length;
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  }
  async json(path: string): Promise<unknown | null> {
    const text = await this.file(path);
    if (text === null) return null;
    const parsed: unknown = JSON.parse(text);
    // An existing file containing JSON null is corruption, never ENOENT.
    if (parsed === null) throw invalid();
    return parsed;
  }
  async verify(): Promise<void> {
    // Recheck directory + file entry fingerprints. This detects concurrent
    // replacement/removal/writes without locks or changing any filesystem data.
    // Not a transaction: it remains a read-only, non-authoritative projection.
    for (const [path, observed] of this.checks) {
      let current: BigIntStats;
      try {
        current = await lstat(path, { bigint: true });
      } catch (error) {
        if (ENOENT(error) && observed === null) continue;
        throw invalid();
      }
      if (current.isSymbolicLink() || observed === null || fingerprint(current) !== observed) throw invalid();
    }
  }
}

/** Strict structural parsing of the private dispatch sidecar subset used here.
 * Existing assignment writer does not export its validator. Mirror its v1
 * record invariants, but do not return notes/errors or instantiate a writer. */
function readDispatch(raw: unknown, ticketId: string): LegacyDispatchEvidence[] {
  if (!obj(raw) || !Array.isArray(raw.records)) throw invalid();
  const seen = new Set<string>();
  let preparedCount = 0;
  return raw.records.map((record: unknown) => {
    if (!obj(record) || !id(record.clientRequestId) || seen.has(record.clientRequestId)
      || record.ticketId !== ticketId || !id(record.assignmentId) || !id(record.toMember)
      || typeof record.note !== "string" || (record.error !== undefined && typeof record.error !== "string")
      || !((record.action === "assign" && record.replacedAssignmentId === "" && record.expectedUpdatedAt === null)
        || (record.action === "reassign" && id(record.replacedAssignmentId) && finite(record.expectedUpdatedAt)))
      || typeof record.outcome !== "string" || !["prepared", "pending-send", "injected", "woken", "revived", "buffered", "failed"].includes(record.outcome)) throw invalid();
    if (record.outcome === "prepared") {
      const prepared = record.prepared;
      if (++preparedCount > 1 || !obj(prepared) || typeof prepared.before !== "string" || typeof prepared.after !== "string"
        || !/^[a-f0-9]{64}$/.test(prepared.before) || !/^[a-f0-9]{64}$/.test(prepared.after)
        || prepared.before === prepared.after || !finite(prepared.assignedAt)
        || !(record.action === "assign" ? prepared.replacedAt === null : finite(prepared.replacedAt))) throw invalid();
    } else if (record.prepared !== undefined) throw invalid();
    seen.add(record.clientRequestId);
    return { clientRequestId: record.clientRequestId, ticketId, assignmentId: record.assignmentId,
      toMember: record.toMember, outcome: record.outcome };
  });
}

/** The route's param is already URL-decoded by Next; never decode twice. */
export function isExecutionTeamLookup(value: string): boolean {
  return typeof value === "string" && value.length <= 256 && !!value.trim()
    && value !== "." && value !== ".." && !/[\/\\\u0000-\u001f\u007f]/u.test(value);
}

/**
 * Returns null only for a missing team directory/config or an unmatched exact
 * alias. No scanning of other teams or user session files. No writes.
 */
export async function readLegacyExecution(teamLookup: string): Promise<TeamExecutionSnapshotV1 | null> {
  if (!isExecutionTeamLookup(teamLookup)) return null;
  const slug = sanitizeTeamName(teamLookup);
  // The configured root itself may be a user-selected symlink. Resolve its
  // canonical location first; nested team/ticket directories must be real.
  let root: string;
  try { root = await realpath(teamsRootDir()); } catch (error) {
    if (ENOENT(error)) return null;
    throw error;
  }
  const reader = new SnapshotReader();
  const teamDir = join(root, slug);
  if (!await reader.directory(teamDir)) return null;
  const config = await reader.json(join(teamDir, "config.json"));
  if (config === null) return null;
  if (!obj(config) || !id(config.name) || !finite(config.createdAt) || !id(config.leadAgentId)
    || (config.leadSessionId !== undefined && !id(config.leadSessionId)) || !Array.isArray(config.members)) throw invalid();
  if (sanitizeTeamName(config.name) !== slug || (teamLookup !== slug && teamLookup !== config.name)) return null;

  const names = new Set<string>();
  const ids = new Set<string>();
  const leads = new Set<string>();
  const members = config.members.map((member: unknown) => {
    if (!obj(member) || !id(member.agentId) || !id(member.name) || names.has(member.name) || ids.has(member.agentId)
      || (member.sessionId !== undefined && !id(member.sessionId))) throw invalid();
    names.add(member.name); ids.add(member.agentId);
    if (member.agentId === config.leadAgentId || member.name === "team-lead"
      || (id(config.leadSessionId) && config.leadSessionId !== "unknown-session" && member.sessionId === config.leadSessionId)) leads.add(member.agentId);
    return { agentId: member.agentId, name: member.name };
  });
  if (leads.size !== 1) throw invalid();
  const leadAgentId = [...leads][0];
  const rawPlan = await reader.json(join(teamDir, "plan.json"));
  let plan;
  if (rawPlan !== null) {
    const parsed = parseTeamPlanRecord(rawPlan);
    // Same generation formula as the built-in plan store's requireCurrent().
    const expectedIncarnation = createHash("sha256")
      .update(JSON.stringify([config.name, config.leadSessionId ?? "", config.createdAt])).digest("hex");
    if (parsed.teamName !== config.name || parsed.incarnationId !== expectedIncarnation
      || (id(config.leadSessionId) && config.leadSessionId !== "unknown-session" && parsed.sessionId !== config.leadSessionId)) throw invalid();
    // The mapper needs only identities. Never return prompts/model settings.
    plan = { incarnationId: parsed.incarnationId, members: parsed.members.map(({ id, name }) => ({ id, name })) };
  }

  const dir = join(teamDir, "tickets");
  const tickets = [];
  const dispatch: LegacyDispatchEvidence[] = [];
  if (await reader.directory(dir)) {
    const names = await readdir(dir);
    if (names.length > MAX_DIRECTORY_ENTRIES) throw invalid();
    const marker = await reader.json(join(dir, ".lifecycle.json"));
    if (marker !== null && (!obj(marker) || !Number.isSafeInteger(marker.generation)
      || Number(marker.generation) < 1 || marker.deleted !== false)) throw invalid();
    const revision = await reader.file(join(dir, ".revision"));
    if (revision !== null && (!/^\d+$/u.test(revision.trim()) || !Number.isSafeInteger(Number(revision.trim())))) throw invalid();
    // Only direct team ticket and sidecar files, not nested sessions/messages.
    for (const name of names.sort()) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const isDispatch = name.endsWith(DISPATCH_SUFFIX);
      const ticketId = name.slice(0, isDispatch ? -DISPATCH_SUFFIX.length : -5);
      if (!isValidTicketId(ticketId)) throw invalid();
      const raw = await reader.json(join(dir, name));
      if (raw === null) throw invalid(); // disappeared after directory enumeration
      if (isDispatch) dispatch.push(...readDispatch(raw, ticketId));
      else {
        const ticket = parseTicket(raw);
        if (ticket.id !== ticketId || ticket.teamName !== config.name) throw invalid();
        // Keep structural ticket DTO for the pure adapter, never return text.
        tickets.push(ticket);
      }
    }
  }
  await reader.verify();
  return projectLegacyTeamEvidence({ teamId: slug, team: { members, leadAgentId }, plan, tickets, dispatch });
}
