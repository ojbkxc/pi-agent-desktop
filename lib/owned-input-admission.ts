import { createHash } from "node:crypto";
import type { PendingComposerMessage } from "./composer-queue-types";
import { validateAgentImages } from "./image-attachments";

export interface OwnedInputTicket {
  readonly sessionId: string;
  readonly incarnationId: string;
  readonly generation: number;
  readonly messageId: string;
  readonly delivery: "steer" | "followUp";
}
export interface OwnedInputAttachment {
  readonly id: string;
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}
export interface OwnedInputSnapshot {
  readonly messageId: string;
  readonly text: string;
  readonly attachments: readonly OwnedInputAttachment[];
}
export interface OwnedInputFacts {
  readonly textSha256: string;
  readonly attachments: readonly { readonly id: string; readonly mimeType: string; readonly byteLength: number; readonly sha256: string }[];
}
export interface PreparedOwnedInputFacts {
  readonly original: OwnedInputFacts;
  readonly normalized: OwnedInputFacts;
}
export type InputDisposition = "started" | "queued" | "handled";

/** Evidence of this invocation only. Another owner may already have claimed the message. */
export type OwnedInputReceipt =
  | { readonly status: "confirmed_unsent"; readonly reason: "stale_before_invoke" | "normalization_failed"; readonly facts?: PreparedOwnedInputFacts }
  | { readonly status: "accepted"; readonly disposition: InputDisposition; readonly scopeCurrent: boolean; readonly sdkSettlement: "resolved" | "rejected"; readonly facts: PreparedOwnedInputFacts }
  | { readonly status: "uncertain"; readonly reason: "missing_receipt" | "conflicting_receipt"; readonly scopeCurrent: boolean; readonly sdkSettlement: "resolved" | "rejected"; readonly facts: PreparedOwnedInputFacts }
  | { readonly status: "uncertain"; readonly reason: "claim_not_granted"; readonly scopeCurrent: boolean; readonly sdkSettlement: "not_invoked"; readonly facts: PreparedOwnedInputFacts };

interface AdmissionOptions {
  /** App-owned, side-effect-free preparation only; never an SDK input hook. */
  normalize(input: OwnedInputSnapshot): Promise<OwnedInputSnapshot>;
  /** Exact process-local owner check; observation only, not authority. */
  isCurrent(ticket: OwnedInputTicket): boolean;
  /** Exact scope, incarnation, generation, delivery, ID and one-shot claim, with no await. */
  claim(ticket: OwnedInputTicket, facts: PreparedOwnedInputFacts): boolean;
  /** Acceptance is not model completion. */
  invoke(input: OwnedInputSnapshot, accepted: (disposition: InputDisposition) => void, ticket: OwnedInputTicket): Promise<unknown>;
}
const identity = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;

function copySnapshot(input: OwnedInputSnapshot, messageId: string, attachmentIds: readonly string[]): OwnedInputSnapshot {
  if (input.messageId !== messageId || typeof input.text !== "string" || !Array.isArray(input.attachments)
      || input.attachments.length !== attachmentIds.length || input.attachments.some((a, i) => a?.id !== attachmentIds[i])
      || validateAgentImages(input.attachments) || (!input.text.trim() && !input.attachments.length)) {
    throw Error("Invalid owned input snapshot");
  }
  return Object.freeze({
    messageId, text: input.text,
    attachments: Object.freeze(input.attachments.map(a => Object.freeze({ id: a.id, type: "image" as const, data: a.data, mimeType: a.mimeType }))),
  });
}
function factsOf(input: OwnedInputSnapshot): OwnedInputFacts {
  return Object.freeze({
    textSha256: createHash("sha256").update(input.text, "utf8").digest("hex"),
    attachments: Object.freeze(input.attachments.map(a => {
      const bytes = Buffer.from(a.data, "base64");
      return Object.freeze({ id: a.id, mimeType: a.mimeType, byteLength: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") });
    })),
  });
}

/** Experimental process-local boundary; no queue storage, legacy RPC migration or cross-process authority.
 * The owner keeps original custody until its own receipt/review transaction. An SDK may enqueue after
 * invocation while input hooks await. This boundary deliberately cannot claim that cancellation.
 */
export function createOwnedInputAttempt(ticket: OwnedInputTicket, item: PendingComposerMessage) {
  if (!identity(ticket.sessionId) || !identity(ticket.incarnationId) || !identity(ticket.messageId)
      || !Number.isSafeInteger(ticket.generation) || ticket.generation < 0
      || (ticket.delivery !== "steer" && ticket.delivery !== "followUp") || ticket.messageId !== item.id
      || item.reviewRequired || validateAgentImages(item.images)) throw Error("Invalid owned input attempt");
  const pinned = Object.freeze({ ...ticket });
  const ids = (item.images ?? []).map((_, i) => pinned.messageId + ":" + i);
  const original = copySnapshot({ messageId: item.id, text: item.message, attachments: (item.images ?? []).map((a, i) => ({ ...a, id: ids[i] })) }, pinned.messageId, ids);
  let operation: Promise<OwnedInputReceipt> | undefined;
  const runOnce = async (opts: AdmissionOptions): Promise<OwnedInputReceipt> => {
    const current = () => { try { return opts.isCurrent(pinned) === true; } catch { return false; } };
    if (!current()) return { status: "confirmed_unsent", reason: "stale_before_invoke" };
    let normalized: OwnedInputSnapshot, facts: PreparedOwnedInputFacts;
    try {
      normalized = copySnapshot(await opts.normalize(original), pinned.messageId, ids);
      facts = Object.freeze({ original: factsOf(original), normalized: factsOf(normalized) });
    } catch { return { status: "confirmed_unsent", reason: "normalization_failed" }; }
    if (!current()) return { status: "confirmed_unsent", reason: "stale_before_invoke", facts };
    // A denial or throw can mean another owner already claimed the same item.
    try {
      if (opts.claim(pinned, facts) !== true) return { status: "uncertain", reason: "claim_not_granted", scopeCurrent: current(), sdkSettlement: "not_invoked", facts };
    } catch { return { status: "uncertain", reason: "claim_not_granted", scopeCurrent: current(), sdkSettlement: "not_invoked", facts }; }
    let disposition: InputDisposition | undefined, conflict = false;
    let sdkSettlement: "resolved" | "rejected" = "resolved";
    try {
      // No await between the successful synchronous owner claim and this call.
      await opts.invoke(normalized, value => {
        if (value !== "started" && value !== "queued" && value !== "handled") { conflict = true; return; }
        if (disposition !== undefined && disposition !== value) conflict = true;
        else disposition = value;
      }, pinned);
    } catch { sdkSettlement = "rejected"; }
    const scopeCurrent = current();
    if (conflict || disposition === undefined) return { status: "uncertain", reason: conflict ? "conflicting_receipt" : "missing_receipt", scopeCurrent, sdkSettlement, facts };
    return { status: "accepted", disposition, scopeCurrent, sdkSettlement, facts };
  };
  return Object.freeze({ ticket: pinned, run(opts: AdmissionOptions) { return operation ??= Promise.resolve().then(() => runOnce(opts)); } });
}
