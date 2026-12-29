/** Bounded non-mutating current mailbox observation. No history, host, worker
 * session files, message bodies, or internal wake token are returned. */
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { sanitizeTeamName } from "../agent-teams-swimlane-store";
import { openScopedTeamObservation, ScopedTeamObservationChanged } from "./scoped-team-observation";
import { MAILBOX_EVIDENCE_LIMIT, type MailboxEvidence, type MailboxEvidenceRow } from "./mailbox-evidence";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const obj = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 256;
const invalid = () => Error("Mailbox evidence incomplete");
export { ScopedTeamObservationChanged as MailboxScopeChanged };
export async function readMailboxEvidence(teamId: string, incarnationId: string, leadSessionId: string): Promise<MailboxEvidence> {
  if (teamId !== sanitizeTeamName(teamId)) throw new ScopedTeamObservationChanged();
  const {reader,dir,plan}=await openScopedTeamObservation(teamId,{incarnationId,leadSessionId});

  const inboxDir = join(dir, "inboxes");
  const rows: MailboxEvidenceRow[] = [];
  const seen = new Set<string>();
  let records = 0;
  if (await reader.directory(inboxDir)) {
    const entries = await readdir(inboxDir);
    if (entries.length > 2048) throw invalid();
    for (const filename of entries.sort()) {
      if (!filename.endsWith(".json") || filename.startsWith(".")) continue;
      const recipient = filename.slice(0, -5);
      if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(recipient)) throw invalid();
      const raw = await reader.json(join(inboxDir, filename));
      if (!Array.isArray(raw) || (records += raw.length) > 20_000) throw invalid();
      for (const message of raw) {
        if (!obj(message) || typeof message.read !== "boolean") throw invalid();
        if (!Object.hasOwn(message, "wakeAttemptId")) continue;
        // A conflicting or malformed held record is not a confirmed empty
        // mailbox. Never try to repair it while reading.
        if (message.read || !id(message.wakeAttemptId) || !id(message.id)) throw invalid();
        const reference = digest([incarnationId, recipient, message.id]);
        if (seen.has(reference)) throw invalid();
        seen.add(reference);
        const time = typeof message.timestamp === "string" ? Date.parse(message.timestamp) : NaN;
        rows.push({ reference, recipient, messageAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
          state: "wake-unconfirmed", origin: "unbound-mailbox" });
      }
    }
  }
  await reader.verify();
  rows.sort((a,b) => (b.messageAt ?? "").localeCompare(a.messageAt ?? "") || a.reference.localeCompare(b.reference));
  // This is an observation fingerprint, not a mutable ledger revision/CAS.
  // All observed rows participate, including those beyond the UI page.
  const revision = digest([teamId, incarnationId, plan.planId, plan.revision, rows]);
  return { schemaVersion: 1, teamId, incarnationId, revision, total: rows.length, rows: rows.slice(0, MAILBOX_EVIDENCE_LIMIT) };
}
