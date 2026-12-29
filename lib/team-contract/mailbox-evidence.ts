/** Read-only evidence DTO; deliberately does not encode delivery or settlement. */
export const MAILBOX_EVIDENCE_LIMIT = 100;
export type MailboxEvidenceRow = {
  reference: string;
  recipient: string;
  messageAt: string | null;
  state: "wake-unconfirmed";
  origin: "unbound-mailbox";
};
export type MailboxEvidence = {
  schemaVersion: 1;
  teamId: string;
  incarnationId: string;
  revision: string;
  total: number;
  rows: MailboxEvidenceRow[];
};
const hex = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const recipient = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(v);
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export function decodeMailboxEvidence(value: unknown, teamId: string, incarnationId: string): MailboxEvidence {
  if (!obj(value) || value.schemaVersion !== 1 || value.teamId !== teamId || value.incarnationId !== incarnationId
    || !hex(value.incarnationId) || !hex(value.revision) || typeof value.total !== "number" || !Number.isSafeInteger(value.total)
    || value.total < 0 || !Array.isArray(value.rows) || value.rows.length !== Math.min(value.total, MAILBOX_EVIDENCE_LIMIT)) throw Error("Invalid mailbox evidence");
  const seen = new Set<string>();
  const rows = value.rows.map((row: unknown): MailboxEvidenceRow => {
    if (!obj(row) || !hex(row.reference) || seen.has(row.reference) || !recipient(row.recipient)
      || row.state !== "wake-unconfirmed" || row.origin !== "unbound-mailbox"
      || !(row.messageAt === null || (typeof row.messageAt === "string" && row.messageAt.length <= 32 && Number.isFinite(Date.parse(row.messageAt))))) throw Error("Invalid mailbox row");
    seen.add(row.reference);
    return { reference: row.reference, recipient: row.recipient, messageAt: row.messageAt, state: row.state, origin: row.origin };
  });
  return { schemaVersion: 1, teamId, incarnationId, revision: value.revision, total: value.total, rows };
}
