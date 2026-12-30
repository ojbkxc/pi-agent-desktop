// Actual native queue transport protocol, fixed synthetic content only.
// This is a test launcher, not an application/production writer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const real = { skip: (process.platform !== "linux" || process.env.PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST !== "1") && "explicit Linux native queue transport required" };
const root = process.env.CARGO_TARGET_DIR
  ? resolve(process.env.CARGO_TARGET_DIR)
  : fileURLToPath(new URL("../src-tauri/crates/session-runtime/target", import.meta.url));
const binary = join(root, "debug", "session-runtime");
const scope = { sessionId: "fixture-session", incarnationId: "fixture-incarnation" };
const owner = "fixture-owner-1";
const sha = (...parts) => { const h = createHash("sha256"); for (const part of parts) h.update(part); return h.digest("hex"); };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaPgPAAIDAYAkYfWXAAAAAElFTkSuQmCC", "base64");
function input(n, normalized = false) {
  const text = "fixture input " + n + (normalized ? " normalized" : "");
  return { text, textSha256: sha(text), attachments: [{ id: "fixture-message-" + n + ":0", mediaType: "image/png", sha256: sha(png), byteLength: png.length, bytes: [...png] }] };
}
function envelope(revision, request, command, ownerId = owner, generation = 1) {
  return { schemaVersion: 1, scope, ownerId, generation, expectedRevision: revision, requestId: "fixture-durable-" + request, command };
}
function frame(id, command, scopeOverride = scope) {
  return JSON.stringify({ schemaVersion: 1, requestId: "fixture-frame-" + id, scope: scopeOverride, command });
}
const apply = envelope => ({ kind: "apply", envelope });
function run(lines) {
  const result = spawnSync(binary, ["--synthetic-queue-transport"], {
    input: lines.join("\n") + "\n", encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, "");
  const replies = result.stdout.trim().split("\n").map(line => {
    assert.ok(Buffer.byteLength(line) <= 16 * 1024);
    return JSON.parse(line);
  });
  return { status: result.status, replies };
}
const begin = { kind: "begin", messageId: "fixture-message-1", ticketId: "fixture-ticket-1", mode: "steer", original: input(1) };
const enqueue = { kind: "enqueue", messageId: begin.messageId, ticketId: begin.ticketId, normalized: input(1, true) };
const handoff = { kind: "begin_handoff", messageId: begin.messageId, ticketId: begin.ticketId, attemptId: "fixture-attempt-1" };
const e1 = envelope(0, "begin", begin), e2 = envelope(1, "enqueue", enqueue), e3 = envelope(2, "handoff", handoff);
const custody = entries => sha("pi-independent-queue-custody-v1\0", JSON.stringify(entries));
let head = sha("pi-independent-queue-genesis-v1\0", JSON.stringify(scope), owner);
function nextHead(previous, revision, envelope, effect) {
  return sha("pi-independent-queue-event-v1\0", previous, JSON.stringify({ revision, envelope, effect }));
}
const genesis = head;
for (const [i, env] of [e1, e2, e3].entries()) head = nextHead(head, i + 1, env, { kind: ["prepared", "enqueued", "handoff_pending"][i] });
const pending = {
  messageId: begin.messageId, ticketId: begin.ticketId, ticketGeneration: 1, mode: "steer",
  original: begin.original, normalized: enqueue.normalized, phase: "handoff_pending", attemptId: handoff.attemptId, evidenceId: null,
};
const checkpoint = { revision: 3, headSha256: head, custodySha256: custody([pending]) };

test("actual queue subprocess verifies canonical durable receipt, readonly writer stop/reopen and no automatic replay", real, () => {
  const e4 = envelope(3, "queue-stop", { kind: "stop" });
  const held = { ...pending, phase: "held_uncertain" };
  const e5 = envelope(4, "retire", { kind: "retire", nextOwnerId: "fixture-owner-2", custodySha256: custody([held]) }, owner, 2);
  const e6 = envelope(5, "reconcile", {
    kind: "reconcile", messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId, evidenceId: "fixture-trusted-test-ack", disposition: "accepted",
  }, "fixture-owner-2", 3);
  const lines = [
    frame("open", { kind: "open" }), frame("begin", apply(e1)), frame("enqueue", apply(e2)), frame("handoff", apply(e3)),
    frame("stop-writer", { kind: "stop" }), frame("inspect-stopped", { kind: "inspect" }),
    frame("bad-resume", { kind: "resume", ...checkpoint, custodySha256: "0".repeat(64) }),
    frame("apply-stopped", apply(e3)), frame("resume", { kind: "resume", ...checkpoint }),
    frame("duplicate", apply(e3)), frame("repeat-new", apply(envelope(3, "repeat", handoff))),
    frame("queue-stop", apply(e4)), frame("retire", apply(e5)),
    frame("late-stale", apply(envelope(3, "late", { kind: "observe", messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId, evidenceId: "fixture-late", disposition: "accepted" }))),
    frame("reconcile", apply(e6)), frame("shutdown", { kind: "shutdown" }),
  ];
  const { status, replies: r } = run(lines);
  assert.equal(status, 0); assert.equal(r.length, lines.length);
  for (const [i, reply] of r.entries()) {
    assert.equal(reply.schemaVersion, 1);
    assert.equal(reply.requestId, JSON.parse(lines[i]).requestId);
  }
  assert.equal(r[0].data.projection.headSha256, genesis);
  assert.equal(r[3].data.projection.headSha256, checkpoint.headSha256);
  assert.equal(r[3].data.projection.custodySha256, checkpoint.custodySha256);
  assert.deepEqual(r[3].data.projection.entries, [pending]);
  assert.equal(r[3].data.receipt.duplicate, false);
  assert.deepEqual(r[4].data.projection, r[3].data.projection);
  assert.deepEqual(r[5].data.projection, r[3].data.projection);
  assert.equal(r[4].phase, "stopped");
  assert.equal(r[6].code, "conflict"); assert.equal(r[6].phase, "stopped");
  assert.equal(r[7].code, "transition");
  assert.deepEqual(r[8].data.projection, r[3].data.projection);
  assert.deepEqual(r[9].data.receipt, { revision: 3, duplicate: true, effect: { kind: "handoff_pending" } });
  assert.deepEqual(r[9].data.projection, r[3].data.projection);
  assert.equal(r[10].code, "invalid");
  assert.deepEqual(r[11].data.projection.entries, [held]);
  assert.equal(r[12].data.projection.ownerId, "fixture-owner-2");
  assert.equal(r[12].data.projection.generation, 3);
  assert.equal(r[13].code, "stale_owner");
  const accepted = { ...held, phase: "accepted", evidenceId: "fixture-trusted-test-ack" };
  const h4 = nextHead(head, 4, e4, { kind: "stopped" });
  const h5 = nextHead(h4, 5, e5, { kind: "transferred" });
  const h6 = nextHead(h5, 6, e6, { kind: "observed", disposition: "accepted" });
  assert.equal(r[14].data.projection.headSha256, h6);
  assert.equal(r[14].data.projection.custodySha256, custody([accepted]));
  assert.deepEqual(r[14].data.projection.entries, [accepted]);
  assert.equal(r[14].data.projection.executionAuthorized, false);
  assert.deepEqual(r[15].data, { temporaryStoreRemoved: true });
  assert.equal(r[15].phase, "closed");
});

test("actual queue frame rejects foreign scope, real content, altered attachment and strict unknown/duplicate wire fields", real, () => {
  const altered = structuredClone(begin); altered.original.attachments[0].bytes[0] = 0;
  const realText = structuredClone(begin); realText.original.text = "other input"; realText.original.textSha256 = sha(realText.original.text);
  const lines = [
    frame("wrong", { kind: "open" }, { ...scope, sessionId: "foreign" }),
    frame("extra", { kind: "open", path: "forbidden" }),
    frame("dup-key", { kind: "open" }).replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
    frame("open", { kind: "open" }), frame("open", apply(e1)),
    frame("real-content", apply(envelope(0, "foreign", realText))),
    frame("bad-bytes", apply(envelope(0, "altered", altered))),
    frame("inspect", { kind: "inspect" }), frame("shutdown", { kind: "shutdown" }),
  ];
  const { status, replies: r } = run(lines);
  assert.equal(status, 0);
  assert.deepEqual(r.map(x => x.code), ["wrong_scope", "invalid_wire", "invalid_wire", null, "duplicate_transport_id", "invalid", "invalid", null, null]);
  assert.equal(r[7].data.projection.revision, 0);
  assert.deepEqual(r[7].data.projection.entries, []);
  assert.equal(r[8].data.temporaryStoreRemoved, true);
});

test("actual queue child EOF and oversized frame fail closed without positive cleanup receipt", real, () => {
  for (const [lines, code] of [[[frame("open", { kind: "open" })], "eof_before_shutdown"], [["x".repeat(8193)], "frame_too_large"]]) {
    const { status, replies } = run(lines);
    assert.equal(status, 1);
    const last = replies.at(-1);
    assert.equal(last.code, code); assert.equal(last.status, "rejected");
    assert.equal(last.phase, "closed"); assert.equal(last.data, null);
  }
});

test("actual proof-bound native handoff pins exact normalized bytes and original epoch across writer reopen and retirement", real, () => {
  const normalizedSha256 = sha("pi-independent-queue-normalized-v1\0", JSON.stringify(enqueue.normalized));
  const beforeHead = nextHead(nextHead(genesis, 1, e1, { kind: "prepared" }), 2, e2, { kind: "enqueued" });
  const command = { kind: "begin_proven_handoff", messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId, normalizedSha256 };
  const proven = envelope(2, "proven", command);
  const binding = {
    schemaVersion: 1, scope, ownerId: owner, generation: 1, revision: 3, previousHeadSha256: beforeHead,
    requestId: proven.requestId, messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId,
    mode: begin.mode, normalizedSha256,
  };
  const proofSha256 = sha("pi-independent-queue-admission-proof-v1\0", JSON.stringify(binding));
  const proof = { binding, proofSha256 };
  const effect = { kind: "handoff_proven", proof };
  const proofHead = nextHead(beforeHead, 3, proven, effect);
  const provenPending = { ...pending, admissionProofSha256: proofSha256 };
  const pin = { revision: 3, headSha256: proofHead, custodySha256: custody([provenPending]) };
  const observation = { kind: "observe_proven", messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId, proofSha256, evidenceId: "fixture-observed-unknown", observation: "unknown" };
  const e4 = envelope(3, "unknown", observation);
  const held = { ...provenPending, phase: "held_uncertain", evidenceId: observation.evidenceId };
  const e5 = envelope(4, "stop-proven", { kind: "stop" });
  const e6 = envelope(5, "transfer-proven", { kind: "retire", nextOwnerId: "fixture-owner-2", custodySha256: custody([held]) }, owner, 2);
  const queued = { ...observation, kind: "reconcile_proven", evidenceId: "fixture-authoritative-reconciliation", observation: "queued" };
  const e7 = envelope(6, "reconciled-proven", queued, "fixture-owner-2", 3);
  const lines = [
    frame("open", { kind: "open" }), frame("begin", apply(e1)), frame("enqueue", apply(e2)),
    frame("wrong-normalized", apply(envelope(2, "wrong-normalized", { ...command, normalizedSha256: "0".repeat(64) }))),
    frame("proven", apply(proven)), frame("stop-writer", { kind: "stop" }), frame("inspect-stopped", { kind: "inspect" }),
    frame("resume", { kind: "resume", ...pin }), frame("duplicate-proof", apply(proven)),
    frame("legacy-bypass", apply(envelope(3, "legacy-bypass", { kind: "observe", messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId, evidenceId: "fixture-legacy-evidence", disposition: "confirmed_unsent" }))),
    frame("wrong-proof", apply(envelope(3, "wrong-proof", { ...observation, proofSha256: "0".repeat(64) }))),
    frame("unknown", apply(e4)), frame("queue-stop", apply(e5)), frame("retire", apply(e6)),
    frame("stale-old-owner", apply(envelope(3, "stale-early", { ...observation, evidenceId: "fixture-stale", observation: "queued" }))),
    frame("auto-after-retire", apply(envelope(6, "auto-after-retire", { ...observation, evidenceId: "fixture-wrong-current", observation: "queued" }, "fixture-owner-2", 3))),
    frame("reconcile", apply(e7)), frame("shutdown", { kind: "shutdown" }),
  ];
  const { status, replies: r } = run(lines);
  assert.equal(status, 0);
  assert.equal(r[3].code, "conflict");
  assert.deepEqual(r[4].data.receipt, { revision: 3, duplicate: false, effect });
  assert.deepEqual(r[4].data.projection.entries, [provenPending]);
  assert.equal(r[4].data.projection.headSha256, pin.headSha256);
  assert.equal(r[4].data.projection.custodySha256, pin.custodySha256);
  for (const i of [5, 6, 7, 8]) assert.deepEqual(r[i].data.projection, r[4].data.projection);
  assert.deepEqual(r[8].data.receipt, { revision: 3, duplicate: true, effect });
  assert.equal(r[9].code, "transition"); assert.equal(r[10].code, "transition");
  const unknownEffect = { kind: "observed_proven", observation: "unknown", disposition: "uncertain" };
  assert.deepEqual(r[11].data.receipt.effect, unknownEffect);
  assert.deepEqual(r[11].data.projection.entries, [held]);
  assert.equal(r[14].code, "stale_owner"); assert.equal(r[15].code, "transition");
  const acceptedEffect = { kind: "observed_proven", observation: "queued", disposition: "accepted" };
  const h4 = nextHead(proofHead, 4, e4, unknownEffect);
  const h5 = nextHead(h4, 5, e5, { kind: "stopped" });
  const h6 = nextHead(h5, 6, e6, { kind: "transferred" });
  const h7 = nextHead(h6, 7, e7, acceptedEffect);
  const accepted = { ...held, phase: "accepted", evidenceId: queued.evidenceId };
  assert.deepEqual(r[16].data.receipt.effect, acceptedEffect);
  assert.equal(r[16].data.projection.headSha256, h7);
  assert.equal(r[16].data.projection.custodySha256, custody([accepted]));
  assert.deepEqual(r[16].data.projection.entries, [accepted]);
  assert.equal(r[16].data.projection.executionAuthorized, false);
  assert.deepEqual(r[17].data, { temporaryStoreRemoved: true });
});

test("actual durable native-inventory retirement checks full source digest and keeps uncertain extraction fenced across reopen", real, () => {
  // Source rows/receipt in this test are explicit synthetic fixtures, not an
  // SDK capture. Runtime must not infer source consumption from an absent row.
  const normalizedSha256 = sha("pi-independent-queue-normalized-v1\0", JSON.stringify(enqueue.normalized));
  const beforeHead = nextHead(nextHead(genesis, 1, e1, { kind: "prepared" }), 2, e2, { kind: "enqueued" });
  const handoffCommand = { kind: "begin_proven_handoff", messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId, normalizedSha256 };
  const proven = envelope(2, "native-handoff", handoffCommand);
  const binding = {
    schemaVersion: 1, scope, ownerId: owner, generation: 1, revision: 3, previousHeadSha256: beforeHead,
    requestId: proven.requestId, messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId,
    mode: begin.mode, normalizedSha256,
  };
  const proofSha256 = sha("pi-independent-queue-admission-proof-v1\0", JSON.stringify(binding));
  const h3 = nextHead(beforeHead, 3, proven, { kind: "handoff_proven", proof: { binding, proofSha256 } });
  const observed = { kind: "observe_proven", messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId, proofSha256, evidenceId: "fixture-native-queued", observation: "queued" };
  const e4 = envelope(3, "native-queued", observed);
  const queued = { ...pending, phase: "accepted", evidenceId: observed.evidenceId, admissionProofSha256: proofSha256 };
  const h4 = nextHead(h3, 4, e4, { kind: "observed_proven", observation: "queued", disposition: "accepted" });
  const row = { queueRowId: "fixture-native-row-1", messageId: begin.messageId, ticketId: begin.ticketId, attemptId: handoff.attemptId, proofSha256, mode: begin.mode, normalizedSha256 };
  const capture = {
    schemaVersion: 1, scope, ownerId: owner, generation: 1, durableRevision: 4, durableHeadSha256: h4,
    custodySha256: custody([queued]), sourceEpoch: "fixture-native-epoch", sourceRevision: 5, captureId: "fixture-source-capture",
    complete: true, dispatchFenced: true, consumerIdle: true, opaqueCount: 0, pendingBlockerCount: 0,
    steering: [row], followUp: [],
  };
  const captureSha256 = sha("pi-independent-native-queue-capture-v1\0", JSON.stringify(capture));
  const nextOwnerId = "fixture-owner-2";
  const e5 = envelope(4, "prepare-native", { kind: "prepare_native_retirement", nextOwnerId, capture, captureSha256 });
  const retirementSha256 = sha("pi-independent-native-queue-retirement-v1\0", JSON.stringify([captureSha256, e5.requestId, nextOwnerId]));
  const retirement = { captureSha256, proofSha256: retirementSha256, nextOwnerId, state: "prepared" };
  const h5 = nextHead(h4, 5, e5, { kind: "native_retirement_prepared", proof: retirement });
  const e6 = envelope(5, "unknown-native-extract", { kind: "mark_native_retirement_unknown", proofSha256: retirementSha256, evidenceId: "fixture-extract-lost" });
  const h6 = nextHead(h5, 6, e6, { kind: "native_retirement_unknown", proofSha256: retirementSha256 });
  const extraction = {
    schemaVersion: 1, scope, ownerId: owner, generation: 1, sourceEpoch: capture.sourceEpoch, captureId: capture.captureId,
    captureSha256, previousSourceRevision: 5, sourceRevision: 6, receiptId: "fixture-source-extracted",
    complete: true, dispatchFenced: true, consumerIdle: true, steering: [row], followUp: [],
    remainingSteering: 0, remainingFollowUp: 0, remainingOpaque: 0, remainingPendingBlockers: 0,
  };
  const extractionSha256 = sha("pi-independent-native-queue-extraction-v1\0", JSON.stringify(extraction));
  const finalCommand = { kind: "reconcile_native_retirement", proofSha256: retirementSha256, extraction, extractionSha256 };
  const e7 = envelope(6, "reconcile-extracted", finalCommand);
  const partial = { ...capture, steering: [] };
  const partialSha = sha("pi-independent-native-queue-capture-v1\0", JSON.stringify(partial));
  const lines = [
    frame("open", { kind: "open" }), frame("begin", apply(e1)), frame("enqueue", apply(e2)),
    frame("handoff", apply(proven)), frame("queued", apply(e4)),
    frame("partial", apply(envelope(4, "partial-native", { kind: "prepare_native_retirement", nextOwnerId, capture: partial, captureSha256: partialSha }))),
    frame("prepare", apply(e5)), frame("blocked-stop", apply(envelope(5, "blocked-stop", { kind: "stop" }))),
    frame("unknown", apply(e6)), frame("stop-writer", { kind: "stop" }),
    frame("resume-writer", { kind: "resume", revision: 6, headSha256: h6, custodySha256: custody([queued]) }),
    frame("blocked-auto", apply(envelope(6, "blocked-auto", { ...finalCommand, kind: "complete_native_retirement" }))),
    frame("reconcile", apply(e7)), frame("shutdown", { kind: "shutdown" }),
  ];
  const { status, replies: r } = run(lines);
  assert.equal(status, 0);
  assert.equal(r[5].code, "conflict");
  assert.deepEqual(r[6].data.receipt.effect, { kind: "native_retirement_prepared", proof: retirement });
  assert.equal(r[6].data.projection.headSha256, h5);
  assert.equal(r[7].code, "transition");
  assert.equal(r[8].data.projection.headSha256, h6);
  assert.deepEqual(r[8].data.projection.nativeRetirement, { ...retirement, state: "uncertain" });
  assert.deepEqual(r[9].data.projection, r[8].data.projection);
  assert.deepEqual(r[10].data.projection, r[8].data.projection);
  assert.equal(r[11].code, "transition");
  const effect = { kind: "native_inventory_transferred", proofSha256: retirementSha256, extractionSha256 };
  const h7 = nextHead(h6, 7, e7, effect);
  const extracted = { ...queued, phase: "held_extracted", nativeQueueMark: { kind: "extracted", sourceReceiptSha256: extractionSha256 } };
  assert.deepEqual(r[12].data.receipt.effect, effect);
  assert.deepEqual(r[12].data.projection.entries, [extracted]);
  assert.equal(r[12].data.projection.headSha256, h7);
  assert.equal(r[12].data.projection.custodySha256, custody([extracted]));
  assert.equal(r[12].data.projection.ownerId, nextOwnerId);
  assert.equal(r[12].data.projection.generation, 2);
  assert.equal(r[12].data.projection.executionAuthorized, false);
  assert.equal(r[12].data.projection.nativeRetirement, undefined);
  assert.deepEqual(r[13].data, { temporaryStoreRemoved: true });
});
