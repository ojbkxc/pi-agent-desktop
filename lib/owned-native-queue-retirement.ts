/**
 * PIXH experimental v1 bridge contract. Test-only, no SDK, storage, network,
 * provider or subprocess imports. The caller owns the real source lease
 * and durable writer. These checks correlate exact observed receipts; they
 * do not authenticate an arbitrary source or authorize real execution.
 */
import { createHash } from "node:crypto";

const SCOPE = { sessionId: "fixture-session", incarnationId: "fixture-incarnation" } as const;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaPgPAAIDAYAkYfWXAAAAAElFTkSuQmCC";
const PNG_BYTES = Buffer.from(PNG, "base64");
const MAX_ROWS = 32, MAX_CHUNK = 8, MAX_REVISION = 512;
const sha = (...parts: (string | Uint8Array)[]) => { const h = createHash("sha256"); for (const part of parts) h.update(part); return h.digest("hex"); };
const hashJson = (domain: string, value: unknown) => sha(domain, JSON.stringify(value));
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
type ErrorCode = "disabled" | "invalid" | "stale" | "duplicate" | "phase" | "uncertain";
export class NativeRetirementAdapterError extends Error {
  constructor(readonly code: ErrorCode) { super(code); this.name = "NativeRetirementAdapterError"; }
}
function requireFact(value: unknown, code: ErrorCode = "invalid"): asserts value { if (!value) throw new NativeRetirementAdapterError(code); }
function record(raw: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  requireFact(raw !== null && typeof raw === "object" && !Array.isArray(raw));
  const proto = Object.getPrototypeOf(raw);
  requireFact(proto === Object.prototype || proto === null);
  const own = Reflect.ownKeys(raw), allowed = [...required, ...optional];
  requireFact(own.every(k => typeof k === "string" && allowed.includes(k)) && required.every(k => own.includes(k)));
  const result: Record<string, unknown> = Object.create(null);
  for (const key of own) {
    const d = Object.getOwnPropertyDescriptor(raw, key);
    requireFact(d && Object.hasOwn(d, "value") && d.enumerable);
    result[key as string] = d.value;
  }
  return result;
}
function array(raw: unknown, limit = MAX_ROWS): unknown[] {
  requireFact(Array.isArray(raw) && raw.length <= limit && Reflect.ownKeys(raw).length === raw.length + 1);
  return Array.from({ length: raw.length }, (_, i) => {
    const d = Object.getOwnPropertyDescriptor(raw, String(i)); requireFact(d && Object.hasOwn(d, "value")); return d.value;
  });
}
function id(raw: unknown, prefix = "fixture-"): string {
  requireFact(typeof raw === "string" && raw.length <= 128 && raw.startsWith(prefix) && raw.length > prefix.length && /^[A-Za-z0-9._:-]+$/u.test(raw));
  return raw;
}
function digest(raw: unknown): string { requireFact(typeof raw === "string" && /^[a-f0-9]{64}$/u.test(raw)); return raw; }
function integer(raw: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  requireFact(typeof raw === "number" && Number.isSafeInteger(raw) && raw >= min && raw <= max); return raw;
}
function exactScope(raw: unknown) {
  const v = record(raw, ["sessionId", "incarnationId"]);
  requireFact(v.sessionId === SCOPE.sessionId && v.incarnationId === SCOPE.incarnationId, "stale");
  return { ...SCOPE };
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}
type Scope = ReturnType<typeof exactScope>;
type Mode = "steer" | "follow_up" | "composer";
function mode(raw: unknown): Mode { requireFact(raw === "steer" || raw === "follow_up" || raw === "composer"); return raw; }
function queueMode(raw: unknown) { requireFact(raw === "all" || raw === "one-at-a-time"); return raw; }
function messageNumber(messageId: string) {
  const m = /^fixture-message-([1-9]|[12][0-9]|3[0-2])$/u.exec(messageId); requireFact(m); return Number(m[1]);
}
type Input = { text: string; textSha256: string; attachments: { id: string; mediaType: string; sha256: string; byteLength: number; bytes: number[] }[] };
function expectedText(messageId: string, normalized: boolean) { return "fixture input " + messageNumber(messageId) + (normalized ? " normalized" : ""); }
function fixtureInput(raw: unknown, messageId: string, normalized: boolean): Input {
  const input = record(raw, ["text", "textSha256", "attachments"]);
  const text = expectedText(messageId, normalized);
  requireFact(input.text === text && input.textSha256 === sha(text));
  const list = array(input.attachments, 1); requireFact(list.length === 1);
  const a = record(list[0], ["id", "mediaType", "sha256", "byteLength", "bytes"]);
  const bytes = array(a.bytes, PNG_BYTES.length).map(x => integer(x, 0, 255));
  requireFact(a.id === messageId + ":0" && a.mediaType === "image/png" && a.sha256 === sha(PNG_BYTES)
    && a.byteLength === PNG_BYTES.length && Buffer.from(bytes).equals(PNG_BYTES));
  return { text, textSha256: sha(text), attachments: [{ id: messageId + ":0", mediaType: "image/png", sha256: sha(PNG_BYTES), byteLength: bytes.length, bytes }] };
}
const normalizedDigest = (input: Input) => hashJson("pi-independent-queue-normalized-v1\0", input);
function nativeInput(rawText: unknown, rawImages: unknown, messageId: string): Input {
  const text = expectedText(messageId, true);
  requireFact(rawText === text);
  const images = array(rawImages, 1); requireFact(images.length === 1);
  const a = record(images[0], ["type", "data", "mimeType"]);
  requireFact(a.type === "image" && a.data === PNG && a.mimeType === "image/png");
  // Decode the actual captured bytes, not a reconstructed app input.
  const captured = Buffer.from(a.data as string, "base64");
  return { text, textSha256: sha(text), attachments: [{ id: messageId + ":0", mediaType: a.mimeType as string, sha256: sha(captured), byteLength: captured.length, bytes: [...captured] }] };
}
const PHASES = ["preparing", "queued", "handoff_pending", "held_unsent", "held_uncertain", "held_extracted", "accepted", "discarded_unsent"] as const;
type EntryPhase = typeof PHASES[number];
type Entry = {
  messageId: string; ticketId: string; ticketGeneration: number; mode: Mode; original: Input; normalized: Input | null;
  phase: EntryPhase; attemptId: string | null; evidenceId: string | null; admissionProofSha256?: string;
  nativeQueueMark?: { kind: "consumed" | "extracted" | "recalled" | "legacy_cleared"; sourceReceiptSha256: string };
};
type Retirement = { captureSha256: string; proofSha256: string; nextOwnerId: string; state: "prepared" | "uncertain" };
type RemovalCursor = { ownerId: string; sourceEpoch: string; observedRevision: number; count: number; prefixSha256: string; algorithm?: "rolling_sha256_v1" };
function removalCursor(raw: unknown): RemovalCursor {
  const c = record(raw, ["ownerId", "sourceEpoch", "observedRevision", "count", "prefixSha256"], ["algorithm"]);
  requireFact(c.algorithm === undefined || c.algorithm === "rolling_sha256_v1");
  const cursor: RemovalCursor = { ownerId: id(c.ownerId), sourceEpoch: id(c.sourceEpoch, "fixture-queue-epoch-"), observedRevision: integer(c.observedRevision), count: integer(c.count, 1, c.algorithm ? MAX_ROWS : MAX_CHUNK), prefixSha256: digest(c.prefixSha256) };
  if (c.algorithm === "rolling_sha256_v1") cursor.algorithm = c.algorithm;
  return cursor;
}
type Projection = {
  schemaVersion: 1; scope: Scope; ownerId: string; generation: number; revision: number; headSha256: string;
  custodySha256: string; entries: Entry[]; executionAuthorized: false; nativeRetirement?: Retirement; nativeRemovalCursor?: RemovalCursor;
};
function retirement(raw: unknown): Retirement {
  const r = record(raw, ["captureSha256", "proofSha256", "nextOwnerId", "state"]);
  requireFact(r.state === "prepared" || r.state === "uncertain");
  return { captureSha256: digest(r.captureSha256), proofSha256: digest(r.proofSha256), nextOwnerId: id(r.nextOwnerId), state: r.state };
}
function projection(raw: unknown): Projection {
  const r = record(raw, ["schemaVersion", "scope", "ownerId", "generation", "revision", "headSha256", "custodySha256", "entries", "executionAuthorized"], ["nativeRetirement", "nativeRemovalCursor"]);
  requireFact(r.schemaVersion === 1 && r.executionAuthorized === false);
  const entries = array(r.entries).map(value => {
    const e = record(value, ["messageId", "ticketId", "ticketGeneration", "mode", "original", "normalized", "phase", "attemptId", "evidenceId"], ["admissionProofSha256", "nativeQueueMark"]);
    const messageId = id(e.messageId); messageNumber(messageId);
    requireFact(typeof e.phase === "string" && PHASES.includes(e.phase as EntryPhase));
    const result: Entry = { messageId, ticketId: id(e.ticketId), ticketGeneration: integer(e.ticketGeneration, 1, MAX_REVISION + 1), mode: mode(e.mode), original: fixtureInput(e.original, messageId, false), normalized: e.normalized === null ? null : fixtureInput(e.normalized, messageId, true), phase: e.phase as EntryPhase, attemptId: e.attemptId === null ? null : id(e.attemptId), evidenceId: e.evidenceId === null ? null : id(e.evidenceId) };
    if (Object.hasOwn(e, "admissionProofSha256")) result.admissionProofSha256 = digest(e.admissionProofSha256);
    if (Object.hasOwn(e, "nativeQueueMark")) {
      const m = record(e.nativeQueueMark, ["kind", "sourceReceiptSha256"]); requireFact(m.kind === "consumed" || m.kind === "extracted" || m.kind === "recalled" || m.kind === "legacy_cleared");
      result.nativeQueueMark = { kind: m.kind, sourceReceiptSha256: digest(m.sourceReceiptSha256) };
    }
    return result;
  });
  requireFact(new Set(entries.map(e => e.messageId)).size === entries.length && new Set(entries.map(e => e.ticketId)).size === entries.length);
  const custodySha256 = digest(r.custodySha256);
  requireFact(hashJson("pi-independent-queue-custody-v1\0", entries) === custodySha256);
  const p: Projection = { schemaVersion: 1, scope: exactScope(r.scope), ownerId: id(r.ownerId), generation: integer(r.generation, 1, MAX_REVISION + 1), revision: integer(r.revision, 0, MAX_REVISION), headSha256: digest(r.headSha256), custodySha256, entries, executionAuthorized: false };
  if (Object.hasOwn(r, "nativeRetirement")) p.nativeRetirement = retirement(r.nativeRetirement);
  if (Object.hasOwn(r, "nativeRemovalCursor")) { p.nativeRemovalCursor = removalCursor(r.nativeRemovalCursor); requireFact(p.nativeRemovalCursor.ownerId === p.ownerId); }
  return p;
}
type Binding = { schemaVersion: 1; scope: Scope; ownerId: string; generation: number; revision: number; previousHeadSha256: string; requestId: string; messageId: string; ticketId: string; attemptId: string; mode: Mode; normalizedSha256: string };
type AdmissionProof = { binding: Binding; proofSha256: string };
function admission(raw: unknown): AdmissionProof {
  const proof = record(raw, ["binding", "proofSha256"]), b = record(proof.binding, ["schemaVersion", "scope", "ownerId", "generation", "revision", "previousHeadSha256", "requestId", "messageId", "ticketId", "attemptId", "mode", "normalizedSha256"]);
  requireFact(b.schemaVersion === 1);
  const binding: Binding = { schemaVersion: 1, scope: exactScope(b.scope), ownerId: id(b.ownerId), generation: integer(b.generation, 1, MAX_REVISION + 1), revision: integer(b.revision, 1, MAX_REVISION), previousHeadSha256: digest(b.previousHeadSha256), requestId: id(b.requestId), messageId: id(b.messageId), ticketId: id(b.ticketId), attemptId: id(b.attemptId), mode: mode(b.mode), normalizedSha256: digest(b.normalizedSha256) };
  const proofSha256 = digest(proof.proofSha256);
  requireFact(hashJson("pi-independent-queue-admission-proof-v1\0", binding) === proofSha256);
  return { binding, proofSha256 };
}
type NativeRow = { queueRowId: string; ticketId: string; proofSha256: string; behavior: "steer" | "followUp"; text: string; images: { type: "image"; data: string; mimeType: string }[]; timestamp: number };
type Row = { queueRowId: string; messageId: string; ticketId: string; attemptId: string; proofSha256: string; mode: Mode; normalizedSha256: string };
type Capture = { schemaVersion: 1; scope: Scope; ownerId: string; generation: number; durableRevision: number; durableHeadSha256: string; custodySha256: string; sourceEpoch: string; sourceRevision: number; captureId: string; complete: true; dispatchFenced: true; consumerIdle: true; opaqueCount: 0; pendingBlockerCount: 0; steering: Row[]; followUp: Row[] };
type Extraction = { schemaVersion: 1; scope: Scope; ownerId: string; generation: number; sourceEpoch: string; captureId: string; captureSha256: string; previousSourceRevision: number; sourceRevision: number; receiptId: string; complete: true; dispatchFenced: true; consumerIdle: true; steering: Row[]; followUp: Row[]; remainingSteering: 0; remainingFollowUp: 0; remainingOpaque: 0; remainingPendingBlockers: 0 };
type PrepareCommand = { kind: "prepare_native_retirement"; nextOwnerId: string; capture: Capture; captureSha256: string };
type CompletionCommand = { kind: "complete_native_retirement" | "reconcile_native_retirement"; proofSha256: string; extraction: Extraction; extractionSha256: string };
interface BoundProof { entry: Entry; proof: AdmissionProof }
function bindProofs(p: Projection, raw: unknown): Map<string, BoundProof> {
  requireFact(!p.nativeRetirement && !p.entries.some(e => e.phase === "handoff_pending" || e.phase === "held_uncertain"), "phase");
  const expected = p.entries.filter(e => e.phase === "accepted" && e.nativeQueueMark?.kind !== "consumed");
  const result = new Map<string, BoundProof>();
  for (const item of array(raw)) {
    const proof = admission(item), b = proof.binding, entry = expected.find(e => e.messageId === b.messageId);
    requireFact(entry && entry.normalized && entry.mode !== "composer" && entry.nativeQueueMark === undefined && entry.evidenceId !== null
      && entry.admissionProofSha256 === proof.proofSha256 && entry.ticketId === b.ticketId && entry.attemptId === b.attemptId
      && entry.ticketGeneration === b.generation && b.generation <= p.generation && b.mode === entry.mode && b.ownerId === p.ownerId
      && b.revision <= p.revision && b.normalizedSha256 === normalizedDigest(entry.normalized));
    requireFact(!result.has(proof.proofSha256), "duplicate");
    result.set(proof.proofSha256, { entry, proof });
  }
  requireFact(result.size === expected.length, "invalid");
  return result;
}
function mapRows(raw: unknown, behavior: NativeRow["behavior"], family: Map<string, BoundProof>) {
  return array(raw).map(value => {
    const n = record(value, ["queueRowId", "ticketId", "proofSha256", "behavior", "text", "images", "timestamp"]);
    const proofSha256 = digest(n.proofSha256), bound = family.get(proofSha256);
    requireFact(bound && n.behavior === behavior);
    const { binding: b } = bound.proof;
    requireFact(n.ticketId === b.ticketId && behavior === (b.mode === "steer" ? "steer" : "followUp"));
    const actual = nativeInput(n.text, n.images, b.messageId);
    requireFact(equal(actual, bound.entry.normalized) && normalizedDigest(actual) === b.normalizedSha256);
    const native: NativeRow = { queueRowId: id(n.queueRowId, "fixture-queue-row-"), ticketId: b.ticketId, proofSha256, behavior, text: actual.text, images: [{ type: "image", data: Buffer.from(actual.attachments[0].bytes).toString("base64"), mimeType: actual.attachments[0].mediaType }], timestamp: integer(n.timestamp) };
    const row: Row = { queueRowId: native.queueRowId, messageId: b.messageId, ticketId: b.ticketId, attemptId: b.attemptId, proofSha256, mode: b.mode, normalizedSha256: b.normalizedSha256 };
    return { native, row };
  });
}
function sourceCapture(raw: unknown, p: Projection, family: Map<string, BoundProof>) {
  const c = record(raw, ["status", "captureId", "epoch", "revision", "complete", "fenced", "idle", "opaqueCount", "pendingCount", "steeringMode", "followUpMode", "steering", "followUp"]);
  requireFact(c.status === "captured" && c.complete === true && c.fenced === true && c.idle === true && c.opaqueCount === 0 && c.pendingCount === 0);
  const steering = mapRows(c.steering, "steer", family), followUp = mapRows(c.followUp, "followUp", family), all = [...steering, ...followUp];
  requireFact(all.length === family.size && new Set(all.map(r => r.row.queueRowId)).size === all.length && new Set(all.map(r => r.row.proofSha256)).size === all.length);
  const expectedFor = (m: Mode) => p.entries.filter(e => e.mode === m && e.admissionProofSha256 && family.has(e.admissionProofSha256)).map(e => e.messageId);
  requireFact(equal(steering.map(x => x.row.messageId), expectedFor("steer")) && equal(followUp.map(x => x.row.messageId), expectedFor("follow_up")));
  if (p.nativeRemovalCursor) requireFact(c.epoch === p.nativeRemovalCursor.sourceEpoch && integer(c.revision) >= p.nativeRemovalCursor.observedRevision, "stale");
  return { captureId: id(c.captureId, "fixture-capture-"), epoch: id(c.epoch, "fixture-queue-epoch-"), revision: integer(c.revision), steeringMode: queueMode(c.steeringMode), followUpMode: queueMode(c.followUpMode), steering, followUp };
}
function eventHead(previous: Projection, requestId: string, command: unknown, effect: unknown) {
  const envelope = { schemaVersion: 1, scope: previous.scope, ownerId: previous.ownerId, generation: previous.generation, expectedRevision: previous.revision, requestId, command };
  return sha("pi-independent-queue-event-v1\0", previous.headSha256, JSON.stringify({ revision: previous.revision + 1, envelope, effect }));
}
function receipt(raw: unknown, expectedRevision: number, effect: { kind: string; proof?: Retirement; proofSha256?: string }) {
  const r = record(raw, ["revision", "duplicate", "effect"]);
  // serde_json's outer Value map can sort keys; reconstruct canonical Rust
  // effect shape before comparing, just like the event hash.
  const rawEffect = effect.kind === "native_retirement_prepared"
    ? record(r.effect, ["kind", "proof"])
    : record(r.effect, ["kind", "proofSha256"]);
  const canonicalEffect = effect.kind === "native_retirement_prepared"
    ? { kind: rawEffect.kind, proof: retirement(rawEffect.proof) }
    : { kind: rawEffect.kind, proofSha256: digest(rawEffect.proofSha256) };
  requireFact(r.revision === expectedRevision && r.duplicate === false && equal(canonicalEffect, effect), "stale");
}
function enabled() {
  requireFact(typeof process !== "undefined" && process.platform === "linux" && process.env.NODE_ENV === "test" && process.env.PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST === "1", "disabled");
}

/** Explicit synthetic-only factory; object-reference source lease is scoped to
 * one local fixture session, fixed sample bytes, and exact durable checkpoint.
 * It does not invoke any SDK methods. Successful claim must be paired by the
 * caller with its exact synchronous source compare/extract, not replayed. */
export function createExperimentalNativeQueueRetirementV1(options: {
  sourceIdentity: object; sourceSessionId: string; projection: unknown; admissionProofs: readonly unknown[];
}) {
  enabled();
  const identity = options.sourceIdentity;
  requireFact(identity !== null && typeof identity === "object" && options.sourceSessionId === SCOPE.sessionId);
  const initial = freeze(projection(options.projection)), family = bindProofs(initial, options.admissionProofs);
  let phase: "fresh" | "mapped" | "prepared" | "claimed" | "observed" | "reconciled" | "uncertain" = "fresh";
  let token: unknown, captured: ReturnType<typeof sourceCapture> | undefined, preparedCommand: PrepareCommand | undefined, prepared: Projection | undefined;
  let completion: CompletionCommand | undefined;
  const sameSource = (source: object) => { enabled(); requireFact(source === identity, "stale"); };
  function sameToken(source: object, candidate: unknown) {
    sameSource(source); requireFact(candidate === token && captured && equal(sourceCapture(candidate, initial, family), captured), "stale");
  }
  return Object.freeze({
    schemaVersion: 1 as const,
    get state() { return phase; },
    prepareCapture(source: object, current: unknown, sourceToken: unknown, nextOwner: string): Readonly<PrepareCommand> {
      sameSource(source); requireFact(phase === "fresh", "duplicate");
      requireFact(equal(projection(current), initial), "stale");
      const nextOwnerId = id(nextOwner); requireFact(nextOwnerId !== initial.ownerId);
      const actual = sourceCapture(sourceToken, initial, family);
      const capture: Capture = { schemaVersion: 1, scope: initial.scope, ownerId: initial.ownerId, generation: initial.generation, durableRevision: initial.revision, durableHeadSha256: initial.headSha256, custodySha256: initial.custodySha256, sourceEpoch: actual.epoch, sourceRevision: actual.revision, captureId: actual.captureId, complete: true, dispatchFenced: true, consumerIdle: true, opaqueCount: 0, pendingBlockerCount: 0, steering: actual.steering.map(x => x.row), followUp: actual.followUp.map(x => x.row) };
      preparedCommand = freeze({ kind: "prepare_native_retirement", nextOwnerId, capture, captureSha256: hashJson("pi-independent-native-queue-capture-v1\0", capture) });
      token = sourceToken; captured = freeze(actual); phase = "mapped";
      return preparedCommand;
    },
    confirmPrepared(source: object, candidate: unknown, current: unknown, durableRequestId: string, durableReceipt: unknown): void {
      requireFact(phase === "mapped" && preparedCommand, "phase"); sameToken(source, candidate);
      const requestId = id(durableRequestId), command = preparedCommand;
      const proof: Retirement = { captureSha256: command.captureSha256, proofSha256: hashJson("pi-independent-native-queue-retirement-v1\0", [command.captureSha256, requestId, command.nextOwnerId]), nextOwnerId: command.nextOwnerId, state: "prepared" };
      const effect = { kind: "native_retirement_prepared", proof };
      receipt(durableReceipt, initial.revision + 1, effect);
      const expected: Projection = { ...initial, revision: initial.revision + 1, headSha256: eventHead(initial, requestId, command, effect), nativeRetirement: proof };
      requireFact(equal(projection(current), expected), "stale");
      prepared = freeze(expected); phase = "prepared";
    },
    claimExtraction(source: object, candidate: unknown, current: unknown): void {
      requireFact(phase === "prepared" && prepared, phase === "claimed" ? "duplicate" : "phase"); sameToken(source, candidate);
      requireFact(equal(projection(current), prepared), "stale");
      phase = "claimed";
    },
    mapExtraction(source: object, candidate: unknown, current: unknown, sourceReceipt: unknown): Readonly<CompletionCommand> {
      requireFact(phase === "claimed" && prepared?.nativeRetirement && preparedCommand && captured, phase === "observed" ? "duplicate" : "phase");
      // A different source/token cannot present this claimed operation.
      sameSource(source); requireFact(candidate === token, "stale");
      // After a possibly destructive extraction, an invalid/absent receipt
      // or changed authentic checkpoint cannot unlock or retry.
      try {
        sameToken(source, candidate); requireFact(equal(projection(current), prepared), "stale");
        const r = record(sourceReceipt, ["status", "captureId", "receiptId", "epoch", "previousRevision", "revision", "complete", "fenced", "idle", "steering", "followUp", "remainingCount", "remainingSteering", "remainingFollowUp", "remainingOpaque", "remainingPending"]);
        requireFact(r.status === "extracted" && r.epoch === captured.epoch && r.captureId === captured.captureId && r.previousRevision === captured.revision && integer(r.revision) > captured.revision && r.complete === true && r.fenced === true && r.idle === true && r.remainingCount === 0 && r.remainingSteering === 0 && r.remainingFollowUp === 0 && r.remainingOpaque === 0 && r.remainingPending === 0);
        const steering = mapRows(r.steering, "steer", family), followUp = mapRows(r.followUp, "followUp", family);
        requireFact(equal(steering, captured.steering) && equal(followUp, captured.followUp));
        const capture = preparedCommand.capture;
        const extraction: Extraction = { schemaVersion: 1, scope: capture.scope, ownerId: capture.ownerId, generation: capture.generation, sourceEpoch: captured.epoch, captureId: captured.captureId, captureSha256: preparedCommand.captureSha256, previousSourceRevision: captured.revision, sourceRevision: integer(r.revision), receiptId: id(r.receiptId, "fixture-extract-"), complete: true, dispatchFenced: true, consumerIdle: true, steering: steering.map(x => x.row), followUp: followUp.map(x => x.row), remainingSteering: 0, remainingFollowUp: 0, remainingOpaque: 0, remainingPendingBlockers: 0 };
        completion = freeze({ kind: "complete_native_retirement", proofSha256: prepared.nativeRetirement.proofSha256, extraction, extractionSha256: hashJson("pi-independent-native-queue-extraction-v1\0", extraction) });
        phase = "observed"; return completion;
      } catch { phase = "uncertain"; throw new NativeRetirementAdapterError("uncertain"); }
    },
    /** Explicit reconciliation of the same retained actual source receipt
     * after exact durable unknown acknowledgement, never implicit resend. */
    reconcileAfterUnknown(source: object, candidate: unknown, current: unknown, durableRequestId: string, evidenceId: string, durableReceipt: unknown): Readonly<CompletionCommand> {
      requireFact(phase === "observed" && completion && prepared?.nativeRetirement, phase === "reconciled" ? "duplicate" : "phase");
      sameToken(source, candidate);
      const command = { kind: "mark_native_retirement_unknown", proofSha256: completion.proofSha256, evidenceId: id(evidenceId) };
      const effect = { kind: "native_retirement_unknown", proofSha256: completion.proofSha256 };
      receipt(durableReceipt, prepared.revision + 1, effect);
      const expected: Projection = { ...prepared, revision: prepared.revision + 1, headSha256: eventHead(prepared, id(durableRequestId), command, effect), nativeRetirement: { ...prepared.nativeRetirement, state: "uncertain" } };
      requireFact(equal(projection(current), expected), "stale");
      phase = "reconciled";
      return freeze({ ...completion, kind: "reconcile_native_retirement" });
    },
  });
}

type RemovalDisposition = "dequeued_for_delivery" | "recalled" | "legacy_cleared";
type RemovalRow = { receiptId: string; previousSourceRevision: number; sourceRevision: number; disposition: RemovalDisposition; row: Row };

/** One-shot mapping of an actual complete removal ledger in an isolated fixture.
 * Dequeue is delivery to the native loop, not model completion. A legacy clear
 * is uncertain. Exact explicit recall is held for review, never auto-replayed.
 * The caller must supply the actual local source result, not a remote assertion.
 * A ledger containing previously committed rows is intentionally rejected;
 * incremental cursor/restart admission requires a separate durable source pin.
 */
type RemovalOptions = {
  sourceIdentity: object; sourceSessionId: string; projection: unknown; admissionProofs: readonly unknown[];
};
export function createExperimentalNativeQueueRemovalV1(options: RemovalOptions) { return createRemovalAdapter(options, "legacy"); }
export function createExperimentalNativeQueueRemovalLedgerV1(options: RemovalOptions) { return createRemovalAdapter(options, "full"); }
/** Explicit rolling source-prefix proof. It verifies the full actual bounded ledger locally,
 * while only a new chunk and (once) a ≤8-row legacy prefix witness reach Rust. */
export function createExperimentalNativeQueueRollingLedgerV1(options: RemovalOptions) { return createRemovalAdapter(options, "rolling"); }
function createRemovalAdapter(options: RemovalOptions, ledgerMode: "legacy" | "full" | "rolling") {
  // Legacy and cursor mapper share validation, but never share wire shapes.
  enabled();
  const identity = options.sourceIdentity;
  requireFact(identity !== null && typeof identity === "object" && options.sourceSessionId === SCOPE.sessionId);
  const initial = freeze(projection(options.projection));
  requireFact(ledgerMode !== "legacy" || !initial.nativeRemovalCursor, "stale");
  requireFact(ledgerMode === "rolling" || !initial.nativeRemovalCursor?.algorithm, "stale");
  const prior = initial.nativeRemovalCursor;
  const rawProofs = array(options.admissionProofs, MAX_ROWS * 2), parsedProofs = rawProofs.map(admission);
  const expected = new Set(initial.entries.filter(e => e.phase === "accepted" && !e.nativeQueueMark).map(e => e.admissionProofSha256));
  const family = bindProofs(initial, prior ? parsedProofs.filter(p => expected.has(p.proofSha256)) : rawProofs);
  // Historical proof bytes are not authority over the current ticket. They
  // are used only to recompute the exact committed prefix; new suffix rows
  // always require current accepted proof and entry.
  const history = new Map(family);
  if (prior) for (const proof of parsedProofs) {
    if (history.has(proof.proofSha256)) continue;
    const b = proof.binding, entry = initial.entries.find(e => e.messageId === b.messageId);
    requireFact(entry?.normalized && b.ownerId === initial.ownerId && b.generation <= initial.generation
      && b.revision <= initial.revision && normalizedDigest(entry.normalized) === b.normalizedSha256);
    history.set(proof.proofSha256, { entry, proof });
  }
  requireFact(new Set(parsedProofs.map(p => p.proofSha256)).size === parsedProofs.length);
  type LedgerItem = { removal: RemovalRow; timestamp: number };
  const prefixDigest = (sourceEpoch: string, rows: LedgerItem[]) => hashJson("pi-independent-native-queue-removal-prefix-v1\0", [initial.scope, initial.ownerId, sourceEpoch, rows]);
  const rollingDigest = (sourceEpoch: string, rows: LedgerItem[]) => rows.reduce((previous, item) =>
    sha("pi-independent-native-queue-removal-rolling-step-v1\0", previous, JSON.stringify(item)),
  hashJson("pi-independent-native-queue-removal-rolling-seed-v1\0", [initial.scope, initial.ownerId, sourceEpoch]));
  let recoveryUsed = false, retainedReviewId: string | null = null;

  let phase: "fresh" | "recall_claimed" | "mapped" | "uncertain" = "fresh";
  let capture: ReturnType<typeof sourceCapture> | undefined, token: unknown, selected: NativeRow[] = [];
  function current(source: object, raw: unknown) {
    enabled(); requireFact(source === identity && equal(projection(raw), initial), "stale");
  }
  function parseRemoval(raw: unknown, epoch: string, observedRevision: number, bindings = family) {
    const r = record(raw, ["receiptId", "epoch", "queueRowId", "ticketId", "proofSha256", "behavior", "text", "images", "timestamp", "previousRevision", "revision", "disposition"]);
    requireFact(r.epoch === epoch && (r.behavior === "steer" || r.behavior === "followUp"));
    requireFact(r.disposition === "dequeued_for_delivery" || r.disposition === "recalled" || r.disposition === "legacy_cleared");
    const previousSourceRevision = integer(r.previousRevision), sourceRevision = integer(r.revision, 1);
    requireFact(sourceRevision === previousSourceRevision + 1 && sourceRevision <= observedRevision);
    const mapped = mapRows([{ queueRowId: r.queueRowId, ticketId: r.ticketId, proofSha256: r.proofSha256, behavior: r.behavior, text: r.text, images: r.images, timestamp: r.timestamp }], r.behavior, bindings)[0];
    const row: RemovalRow = { receiptId: id(r.receiptId, "fixture-row-removal-"), previousSourceRevision, sourceRevision, disposition: r.disposition, row: mapped.row };
    return { row, native: mapped.native };
  }
  function mapObservation(source: object, rawProjection: unknown, observed: unknown, recalled?: { sourceToken: unknown; result: unknown }) {
      requireFact(phase === "fresh" || phase === "recall_claimed", "duplicate");
      // Deny cross-source or stale journal requests before changing local state.
      current(source, rawProjection);
      try {
        const o = record(observed, ["status", "epoch", "revision", "coverageComplete", "opaqueRemovedCount", "receipts"]);
        requireFact(o.status === "observed" && o.coverageComplete === true && o.opaqueRemovedCount === 0);
        const sourceEpoch = id(o.epoch, "fixture-queue-epoch-"), observedRevision = integer(o.revision);
        const prefixCount = prior?.count ?? 0;
        const mapped = array(o.receipts, ledgerMode === "rolling" ? MAX_ROWS : MAX_CHUNK).map((x, i) => parseRemoval(x, sourceEpoch, observedRevision, i < prefixCount ? history : family));
        const rows: LedgerItem[] = mapped.map(x => ({ removal: x.row, timestamp: x.native.timestamp }));
        if (prior) requireFact(sourceEpoch === prior.sourceEpoch && initial.ownerId === prior.ownerId
          && observedRevision > prior.observedRevision && mapped.length > prior.count
          && (prior.algorithm === "rolling_sha256_v1" ? rollingDigest : prefixDigest)(sourceEpoch, rows.slice(0, prior.count)) === prior.prefixSha256
          && mapped.slice(prior.count).every(x => x.row.sourceRevision > prior.observedRevision), "stale");
        requireFact(mapped.length && mapped.length - prefixCount <= MAX_CHUNK && new Set(mapped.map(x => x.row.receiptId)).size === mapped.length
          && new Set(mapped.map(x => x.row.row.queueRowId)).size === mapped.length && new Set(mapped.map(x => x.row.row.proofSha256)).size === mapped.length);
        for (let i = 1; i < mapped.length; i++) {
          const a = mapped[i - 1].row, b = mapped[i].row;
          requireFact(b.sourceRevision >= a.sourceRevision && (b.sourceRevision !== a.sourceRevision || b.disposition === a.disposition));
        }
        const recalls = mapped.slice(prefixCount).filter(x => x.row.disposition === "recalled");
        let recallProof: { captureId: string; recallId: string; previousSourceRevision: number; sourceRevision: number; selectedRowIds: string[]; reviewId: string | null } | null = null;
        if (phase === "recall_claimed") {
          requireFact(capture && recalled && recalled.sourceToken === token && equal(sourceCapture(token, initial, family), capture));
          const r = record(recalled.result, ["status", "recallId", "captureId", "epoch", "previousRevision", "revision", "receipts", "remainingSteering", "remainingFollowUp", "remainingOpaque", "remainingPending"]);
          const recallId = id(r.recallId, "fixture-recall-");
          requireFact(r.status === "recalled" && r.captureId === capture.captureId && r.epoch === capture.epoch && sourceEpoch === capture.epoch
            && r.previousRevision === capture.revision && r.revision === capture.revision + 1 && observedRevision === r.revision
            && r.remainingOpaque === 0 && r.remainingPending === 0);
          const selectedIds = new Set(selected.map(x => x.queueRowId));
          requireFact(r.remainingSteering === capture.steering.filter(x => !selectedIds.has(x.row.queueRowId)).length
            && r.remainingFollowUp === capture.followUp.filter(x => !selectedIds.has(x.row.queueRowId)).length);
          const direct = array(r.receipts).map(x => parseRemoval(x, sourceEpoch, observedRevision));
          requireFact(equal(direct, recalls) && equal(direct.map(x => x.native), selected)
            && direct.every(x => x.row.previousSourceRevision === capture?.revision && x.row.sourceRevision === r.revision));
          recallProof = { captureId: capture.captureId, recallId, previousSourceRevision: capture.revision, sourceRevision: integer(r.revision), selectedRowIds: selected.map(x => x.queueRowId), reviewId: retainedReviewId };
        } else requireFact(!recalled && !recalls.length);
        const receipt = { schemaVersion: 1 as const, scope: initial.scope, ownerId: initial.ownerId, generation: initial.generation, sourceEpoch, observedRevision, rows: mapped.map(x => x.row) };
        phase = "mapped";
        if (ledgerMode === "rolling") return freeze({ kind: "observe_native_removal_ledger_chunk" as const, chunk: {
          schemaVersion: 1 as const, scope: initial.scope, ownerId: initial.ownerId, generation: initial.generation,
          sourceEpoch, observedRevision, previousCursor: prior ?? null,
          legacyPrefix: prior && !prior.algorithm ? rows.slice(0, prefixCount) : null,
          rows: rows.slice(prefixCount), recallProof,
        } });
        if (ledgerMode === "full") return freeze({ kind: "observe_native_removal_ledger" as const, ledger: {
          schemaVersion: 1 as const, scope: initial.scope, ownerId: initial.ownerId, generation: initial.generation,
          sourceEpoch, observedRevision, previousCursor: prior ?? null, rows, recallProof,
        } });
        return freeze({ kind: "observe_native_removals" as const, receipt });
      } catch {
        phase = "uncertain";
        throw new NativeRetirementAdapterError("uncertain");
      }
  }
  return Object.freeze({
    schemaVersion: 1 as const,
    get state() { return phase; },
    claimRecall(source: object, rawProjection: unknown, sourceToken: unknown, queueRowIds: readonly string[]) {
      current(source, rawProjection); requireFact(phase === "fresh", "duplicate");
      const actual = sourceCapture(sourceToken, initial, family);
      const ids = array(queueRowIds).map(x => id(x, "fixture-queue-row-"));
      requireFact(ids.length && new Set(ids).size === ids.length);
      const rows = [...actual.steering, ...actual.followUp].map(x => x.native).filter(x => ids.includes(x.queueRowId));
      requireFact(rows.length === ids.length);
      token = sourceToken; capture = freeze(actual); selected = freeze(rows); phase = "recall_claimed";
    },
    mapObservation,
    /** No retry of a destructive SDK operation. This only permits one
     * explicitly reviewed remapping of retained actual recall evidence,
     * after authoritative readback still equals the pre-commit checkpoint.
     * A committed/journal-changed outcome must be read, not resubmitted. */
    recoverRecall(source: object, rawProjection: unknown, observed: unknown, recalled: { sourceToken: unknown; result: unknown }, reviewId: string) {
      current(source, rawProjection); id(reviewId, "fixture-review-");
      requireFact(ledgerMode !== "legacy" && !recoveryUsed && capture && token === recalled.sourceToken && (phase === "uncertain" || phase === "mapped"), "phase");
      recoveryUsed = true; retainedReviewId = reviewId; phase = "recall_claimed";
      return mapObservation(source, rawProjection, observed, recalled);
    },

  });
}
