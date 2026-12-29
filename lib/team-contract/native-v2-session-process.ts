/** Node-only development/test bridge to the actual fixed Rust synthetic actor.
 * No route/UI import, user path, arbitrary executable, shell, model or worker.
 * Never use this bridge as a production writer or migration authorization. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, realpath, rmdir, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifySyntheticReplayReceiptV2, type SyntheticReplayReceiptV2 } from "./baseline-v2-receipt";
import type { SyntheticEnvelopeV2 } from "./baseline-v2";

import { FIXTURE, TEAM, INC, PLAN, REVIEW, expectedPlan } from "./native-v2-session-fixture";
const DECISION = "f5abab11b4e5ec85be8b219c180f45c0631249626b285545eb143c4600ef0c9d";
const PROFILE = "v2-session-rehearsal";
const BIN = "owned-team-v2-session-rehearsal";
const BUILD_SEGMENTS = ["src-tauri", "crates", "team-store", "target", "debug"] as const;
const MAX_FRAME = 4096, MAX_REPLY = 16 * 1024, MAX_SEQUENCE = 64;
const FRAME_TIMEOUT_MS = 15_000, LIFETIME_MS = 60_000, REAP_MS = 5_000;
const SCOPE = Object.freeze({ fixtureId: FIXTURE, teamId: TEAM, incarnationId: INC, planSha256: PLAN, reviewedSnapshotSha256: REVIEW });
const PHASES = ["fresh", "prepared", "running", "stopped", "cancelled", "faulted", "closed", "unsupported", "unavailable"] as const;
type Phase = typeof PHASES[number];
type Step = "admit_t1" | "report_t1" | "accept_t1" | "admit_t4";
type Command = { kind: "prepare" | "cancel" | "inspect" | "stop" | "shutdown" }
  | { kind: "commit"; preparationSha256: string }
  | { kind: "apply"; step: Step; expectedRevision: number }
  | { kind: "resume"; revision: number; headSha256: string }
  | ({ kind: "read_events" } & NativeV2EventCursor);
type WireReply = { schemaVersion: 2; requestId: string; status: "reply" | "rejected" | "unknown"; state: Phase; code: string | null; data: unknown };
type ReadonlyDeep<T> = T extends readonly (infer U)[] ? readonly ReadonlyDeep<U>[]
  : T extends object ? { readonly [K in keyof T]: ReadonlyDeep<T[K]> } : T;
type Closure = Readonly<{ reaped: boolean; temporaryRootRemoved: boolean }>;
export class NativeV2SessionError extends Error {
  constructor(readonly code: string, readonly outcome: "not-attempted" | "unknown", readonly closure?: Closure) {
    super(code); this.name = "NativeV2SessionError";
  }
}
type Preparation = Readonly<{
  preparationSha256: string;
  profileScopeSha256: string;
  planSha256: typeof PLAN;
  reviewedSnapshotSha256: typeof REVIEW;
  initialRevision: 0;
  executionAuthorized: false;
  importAuthorized: false;
  productionApprovalAuthorized: false;
  humanIdentityAuthenticated: false;
}>;
export type NativeV2SessionProjection = Readonly<{
  provenance: "native-rust-synthetic-session";
  requestId: string;
  binarySha256: string;
  receipt: ReadonlyDeep<SyntheticReplayReceiptV2>;
}>;
export type NativeV2ApplyResult =
  | Readonly<{ status: "applied" | "duplicate"; revision: number; commandId: string; projection: NativeV2SessionProjection }>
  | Readonly<{ status: "rejected"; code: "domain_rejected"; error: string; projection: NativeV2SessionProjection }>;
export type NativeV2EventCursor = {
  snapshotRevision: number; snapshotHeadSha256: string;
  afterRevision: number; afterHeadSha256: string; limit: number;
};
export type NativeV2EventPage = ReadonlyDeep<{
  schemaVersion: 2;
  kind: "synthetic-v2-event-page";
  scope: { fixtureId: string; teamId: string; incarnationId: string; planSha256: string };
  snapshotRevision: number; snapshotHeadSha256: string;
  afterRevision: number; afterHeadSha256: string;
  nextRevision: number; nextHeadSha256: string; hasMore: boolean;
  events: { revision: number; envelope: SyntheticEnvelopeV2 }[];
  importAuthorized: false; executionAuthorized: false;
}>;
export type NativeV2EventPageResult =
  | Readonly<{status:"ready"; provenance:"native-rust-synthetic-event-page"; requestId:string; binarySha256:string; page:NativeV2EventPage}>
  | Readonly<{status:"rejected";code:"snapshot_changed"|"cursor_mismatch"}>;
type Rejected = Readonly<{ status: "rejected"; code: "confirmation_mismatch" | "checkpoint_mismatch" }>;
const issued = new WeakSet<object>();
export function isNativeV2SessionProjection(value: unknown): value is NativeV2SessionProjection {
  return value !== null && typeof value === "object" && issued.has(value);
}
function freeze<T>(value: T): ReadonlyDeep<T> {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as ReadonlyDeep<T>;
}
function sha(text: string | Buffer): string { return createHash("sha256").update(text).digest("hex"); }
function hex(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value); }
function integer(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8192; }
function protocol(code = "invalid_reply"): never { throw new NativeV2SessionError(code, "unknown"); }
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) protocol();
  return value as Record<string, unknown>;
}
function decodeReply(bytes: Buffer, id: string): WireReply {
  let text: string, parsed: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
    // Rust emits compact canonical JSON; reject duplicate/escaped aliases,
    // noncanonical spelling or extra whitespace before validating shape.
    if (JSON.stringify(parsed) !== text) protocol();
  } catch { protocol(); }
  const v = record(parsed, ["schemaVersion", "requestId", "status", "state", "code", "data"]);
  if (v.schemaVersion !== 2 || v.requestId !== id) protocol("uncorrelated_reply");
  if (!(PHASES as readonly unknown[]).includes(v.state) || (v.status !== "reply" && v.status !== "rejected" && v.status !== "unknown")) protocol();
  if (v.status === "reply" ? v.code !== null : typeof v.code !== "string" || !/^[a-z_]{1,64}$/u.test(v.code)) protocol();
  return v as WireReply;
}
function expectedEnvelope(step: Step, revision: number): SyntheticEnvelopeV2 {
  const t1 = `${FIXTURE}:task:t-1`, resultId = `${FIXTURE}:result:session-r1`;
  const fields = {
    admit_t1: ["session-admit-t1", "m-1", { type: "admit_task", taskId: t1 }],
    report_t1: ["session-report-t1", "m-3", { type: "report_result", taskId: t1, resultId }],
    accept_t1: ["session-accept-t1", "m-4", { type: "accept_result", taskId: t1, resultId }],
    admit_t4: ["session-admit-t4", "m-1", { type: "admit_task", taskId: `${FIXTURE}:task:t-4` }],
  } as const;
  if (!Object.hasOwn(fields, step) || !integer(revision)) throw new NativeV2SessionError("invalid_command", "not-attempted");
  const [commandId, actor, command] = fields[step];
  return { schemaVersion: 2, teamId: TEAM, incarnationId: INC, expectedRevision: revision,
    commandId: `${FIXTURE}:command:${commandId}`, actorId: `${FIXTURE}:member:${actor}`, command };
}
const DOMAIN_ERRORS = new Set(["wrong_version", "wrong_incarnation", "invalid_identity", "unknown_actor", "command_conflict",
  "revision_conflict", "limit_exceeded", "wrong_role", "unknown_task", "invalid_transition", "dependency_unaccepted",
  "worker_busy", "capacity_exceeded", "wrong_owner", "result_conflict"]);
function decodePreparation(raw: unknown): Preparation {
  const data = record(raw, ["preparationSha256", "receipt"]);
  const r = record(data.receipt, ["schemaVersion","kind","profileId","profileScopeSha256","teamId","incarnationId","fixtureId",
    "planSha256","reviewDecisionSha256","reviewedSnapshotSha256","initialRevision","queueCapacity",
    "humanIdentityAuthenticated","productionApprovalAuthorized","importAuthorized","executionAuthorized"]);
  if (!hex(data.preparationSha256) || !hex(r.profileScopeSha256) ||
      r.schemaVersion !== 2 || r.kind !== "synthetic-v2-reviewed-writer-preparation" || r.profileId !== PROFILE ||
      r.teamId !== TEAM || r.incarnationId !== INC || r.fixtureId !== FIXTURE || r.planSha256 !== PLAN ||
      r.reviewDecisionSha256 !== DECISION || r.reviewedSnapshotSha256 !== REVIEW || r.initialRevision !== 0 || r.queueCapacity !== 2 ||
      r.humanIdentityAuthenticated !== false || r.productionApprovalAuthorized !== false || r.importAuthorized !== false || r.executionAuthorized !== false) protocol("preparation_mismatch");
  // json! emits map fields in sorted order; hash the exact Rust struct order.
  const canonical = { schemaVersion: 2, kind: "synthetic-v2-reviewed-writer-preparation", profileId: PROFILE,
    profileScopeSha256: r.profileScopeSha256, teamId: TEAM, incarnationId: INC, fixtureId: FIXTURE,
    planSha256: PLAN, reviewDecisionSha256: DECISION, reviewedSnapshotSha256: REVIEW, initialRevision: 0, queueCapacity: 2,
    humanIdentityAuthenticated: false, productionApprovalAuthorized: false, importAuthorized: false, executionAuthorized: false };
  if (sha(JSON.stringify(canonical)) !== data.preparationSha256) protocol("preparation_mismatch");
  return Object.freeze({ preparationSha256: data.preparationSha256, profileScopeSha256: r.profileScopeSha256,
    planSha256: PLAN, reviewedSnapshotSha256: REVIEW, initialRevision: 0, executionAuthorized: false,
    importAuthorized: false, productionApprovalAuthorized: false, humanIdentityAuthenticated: false });
}
function sameIdentity(a: BigIntStats, b: BigIntStats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function ownerFile(stat: BigIntStats): boolean {
  return stat.isFile() && stat.nlink === BigInt(1) && stat.uid === BigInt(process.getuid!()) && (stat.mode & BigInt(0o022)) === BigInt(0);
}
function unchanged(a: BigIntStats, b: BigIntStats): boolean {
  return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && b.mode === a.mode;
}
async function fixedArtifact(): Promise<{ handle: FileHandle; digest: string }> {
  // Module location, not cwd/config/caller input. Never search PATH or use a
  // CARGO_TARGET_DIR/command override. Development build stamp is integrity
  // evidence against accidental replacement, not a signature/same-user sandbox.
  const root = await realpath(resolve(fileURLToPath(new URL("../../", import.meta.url))));
  const rootStat = await lstat(root, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.uid !== BigInt(process.getuid!()) || (rootStat.mode & BigInt(0o022)) !== BigInt(0)) throw new Error("untrusted_build_directory");
  let dir = root;
  for (const seg of BUILD_SEGMENTS) {
    dir = join(dir, seg);
    const stat = await lstat(dir, { bigint: true });
    if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & BigInt(0o022)) !== BigInt(0)) throw new Error("untrusted_build_directory");
  }
  const path = join(dir, BIN), digestPath = join(dir, `${BIN}.sha256`);
  const before = await lstat(path, { bigint: true }), stampBefore = await lstat(digestPath, { bigint: true });
  if (!ownerFile(before) || !ownerFile(stampBefore) || before.size > BigInt(128) * BigInt(1024) * BigInt(1024) || before.size < BigInt(4) ||
      (before.mode & BigInt(0o100)) === BigInt(0) || stampBefore.size !== BigInt(65)) throw new Error("untrusted_artifact");
  const stamp = await open(digestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let expected: string;
  try {
    const st = await stamp.stat({ bigint: true });
    if (!unchanged(stampBefore, st)) throw new Error("untrusted_stamp");
    const buf = Buffer.alloc(66);
    const { bytesRead } = await stamp.read(buf, 0, 66, 0);
    const line = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, bytesRead));
    if (bytesRead !== 65 || !/^[0-9a-f]{64}\n$/u.test(line) || !unchanged(st, await stamp.stat({ bigint: true }))) throw new Error("untrusted_stamp");
    expected = line.slice(0, -1);
  } finally { await stamp.close(); }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await handle.stat({ bigint: true });
    if (!unchanged(before, actual)) throw new Error("untrusted_artifact");
    const hash = createHash("sha256"), buffer = Buffer.alloc(1024 * 1024);
    let position = 0;
    while (position < Number(actual.size)) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(actual.size) - position), position);
      if (bytesRead <= 0 || (position === 0 && (bytesRead < 4 || !buffer.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))))) throw new Error("invalid_elf");
      hash.update(buffer.subarray(0, bytesRead)); position += bytesRead;
    }
    const digest = hash.digest("hex");
    if (digest !== expected || !unchanged(actual, await handle.stat({ bigint: true }))) throw new Error("artifact_digest_mismatch");
    return { handle, digest };
  } catch (error) { await handle.close(); throw error; }
}
type Scratch = { path: string; identity: BigIntStats };
async function createScratch(): Promise<Scratch> {
  // Fixed Linux system temp parent, never caller-provided TMPDIR/HOME.
  const parent = await realpath("/tmp");
  const path = await mkdtemp(join(parent, "pi-v2-node-bridge-"));
  const identity = await lstat(path, { bigint: true });
  if (!identity.isDirectory() || identity.uid !== BigInt(process.getuid!()) || (identity.mode & BigInt(0o077)) !== BigInt(0)) throw new Error("untrusted_scratch");
  return { path, identity };
}
async function removeEmptyScratch(scratch: Scratch, reaped: boolean): Promise<boolean> {
  // No recursive deletion, especially after a forced kill. Never remove
  // while child alive or infer child-side cleanup from JavaScript state.
  if (!reaped) return false;
  try {
    const now = await lstat(scratch.path, { bigint: true });
    if (!now.isDirectory() || !sameIdentity(now, scratch.identity)) return false;
    await rmdir(scratch.path); return true;
  } catch { return false; }
}

class SyntheticNativeSession {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #scratch: Scratch;
  readonly #binarySha256: string;
  get binarySha256(): string { return this.#binarySha256; }
  readonly #nonce = randomUUID();
  #seq = 0;
  #phase: Phase = "fresh";
  #active = false;
  #failed: string | null = null;
  #pending: { id: string; resolve: (value: WireReply) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  #buffer = Buffer.alloc(0);
  #exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  #spawnFailed = false;
  #termination: Promise<Closure> | null = null;
  #lifetime: ReturnType<typeof setTimeout>;
  #revision = 0;
  #head = PLAN;
  #events: { revision: number; envelope: SyntheticEnvelopeV2 }[] = [];
  #preparation: Preparation | null = null;

  constructor(child: ChildProcessWithoutNullStreams, scratch: Scratch, binarySha256: string) {
    this.#child = child; this.#scratch = scratch; this.#binarySha256 = binarySha256;
    child.on("error", () => { if (!child.pid) this.#spawnFailed = true; this.#fail("child_error"); });
    child.on("exit", (code, signal) => {
      this.#exit = { code, signal };
      // exit can precede the final stdout data. Wait for close before
      // classifying missing reply, while retaining actual reaping evidence.
    });
    child.on("close", () => {
      if (this.#pending || this.#phase !== "closed") this.#fail("child_exit");
    });
    child.stdout.on("data", (chunk: Buffer) => this.#onData(chunk));
    child.stdout.on("error", () => this.#fail("stdout_error"));
    child.stdin.on("error", () => this.#fail("stdin_error"));
    child.stderr.on("data", () => this.#fail("unexpected_stderr"));
    child.stderr.on("error", () => this.#fail("stderr_error"));
    this.#lifetime = setTimeout(() => this.#fail("lifetime_timeout"), LIFETIME_MS);
  }
  get phase(): Phase { return this.#phase; }
  #fail(code: string) {
    if (this.#failed) return;
    this.#failed = code;
    this.#phase = "faulted";
    const pending = this.#pending; this.#pending = null;
    if (pending) { clearTimeout(pending.timer); pending.reject(new NativeV2SessionError(code, "unknown")); }
    void this.#terminate();
  }
  #onData(chunk: Buffer) {
    if (this.#failed) return;
    if (!this.#pending || !Buffer.isBuffer(chunk) || this.#buffer.length + chunk.length > MAX_REPLY) { this.#fail("unsolicited_or_oversize_reply"); return; }
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const newline = this.#buffer.indexOf(10);
    if (newline < 0) return;
    if (newline !== this.#buffer.length - 1) { this.#fail("multiple_or_partial_reply"); return; }
    const pending = this.#pending;
    try {
      const reply = decodeReply(this.#buffer.subarray(0, newline), pending.id);
      this.#buffer = Buffer.alloc(0); this.#pending = null;
      clearTimeout(pending.timer);
      pending.resolve(reply);
    } catch { this.#fail("invalid_or_uncorrelated_reply"); }
  }
  async #waitReaped(): Promise<boolean> {
    const until = performance.now() + REAP_MS;
    while (!this.#exit && !this.#spawnFailed && performance.now() < until) await new Promise<void>(r => setTimeout(r, 20));
    return !!this.#exit || this.#spawnFailed;
  }
  #terminate(): Promise<Closure> {
    if (this.#termination) return this.#termination;
    clearTimeout(this.#lifetime);
    this.#termination = (async () => {
      this.#child.stdin.destroy();
      if (!this.#exit && !this.#spawnFailed) { try { this.#child.kill("SIGKILL"); } catch { /* verify reaping below */ } }
      const reaped = await this.#waitReaped();
      this.#child.stdout.destroy(); this.#child.stderr.destroy();
      return Object.freeze({ reaped, temporaryRootRemoved: await removeEmptyScratch(this.#scratch, reaped) });
    })();
    return this.#termination;
  }
  async dispose(): Promise<Closure> {
    // Caller abandons, not a durable cancellation/rollback claim.
    if (this.#phase !== "closed") this.#fail("disposed");
    return this.#terminate();
  }
  async #operation<T>(phases: readonly Phase[], work: () => Promise<T>): Promise<T> {
    if (this.#active) throw new NativeV2SessionError("busy", "not-attempted");
    if (this.#failed || this.#exit || !phases.includes(this.#phase)) throw new NativeV2SessionError("wrong_state", "not-attempted");
    this.#active = true;
    try {
      const result = await work();
      if (this.#failed) protocol(this.#failed);
      return result;
    } catch (error) {
      if (error instanceof NativeV2SessionError && error.outcome === "not-attempted") throw error;
      const code = error instanceof NativeV2SessionError ? error.code : "unverified_result";
      this.#fail(code);
      throw new NativeV2SessionError(code, "unknown", await this.#terminate());
    } finally { this.#active = false; }
  }
  #send(command: Command): Promise<WireReply> {
    if (this.#failed || this.#exit || this.#pending) protocol("child_unavailable");
    // Reserve one final frame for graceful shutdown.
    if (this.#seq >= MAX_SEQUENCE - (command.kind === "shutdown" ? 0 : 1)) throw new NativeV2SessionError("frame_limit", "not-attempted");
    const id = `bridge-${this.#nonce}-${++this.#seq}`;
    const frame = Buffer.from(JSON.stringify({ schemaVersion: 2, requestId: id, scope: SCOPE, command }) + "\n");
    if (frame.length > MAX_FRAME + 1) throw new NativeV2SessionError("frame_too_large", "not-attempted");
    return new Promise<WireReply>((resolve, reject) => {
      const timer = setTimeout(() => this.#fail("reply_timeout"), FRAME_TIMEOUT_MS);
      this.#pending = { id, resolve, reject, timer };
      // One small frame in flight. No next write before corresponding receipt.
      this.#child.stdin.write(frame, error => { if (error) this.#fail("write_error"); });
    });
  }
  #expect(reply: WireReply, state: Phase): unknown {
    if (reply.status !== "reply" || reply.state !== state) protocol("unexpected_reply");
    this.#phase = state;
    return reply.data;
  }
  async #projection(reply: WireReply, state: Phase, revision = this.#revision, head = this.#head): Promise<NativeV2SessionProjection> {
    const data = record(this.#expect(reply, state), ["revision", "headSha256", "receiptJson"]);
    if (data.revision !== revision || data.headSha256 !== head || typeof data.receiptJson !== "string" || Buffer.byteLength(data.receiptJson) > MAX_REPLY) protocol("checkpoint_mismatch");
    // Independent expected head from previously confirmed commands, not the
    // child's asserted check point. Existing verifier checks every event/state.
    const receipt = await verifySyntheticReplayReceiptV2(data.receiptJson, { plan: expectedPlan(), planSha256: PLAN, revision, headSha256: head });
    if (this.#failed) protocol(this.#failed);
    const projection = freeze({ provenance: "native-rust-synthetic-session" as const, requestId: reply.requestId, binarySha256: this.binarySha256, receipt });
    issued.add(projection);
    return projection;
  }
  prepare(): Promise<Preparation> {
    return this.#operation(["fresh"], async () => {
      const result = decodePreparation(this.#expect(await this.#send({ kind: "prepare" }), "prepared"));
      this.#preparation = result; return result;
    });
  }
  commit(preparationSha256: string): Promise<NativeV2SessionProjection | Rejected> {
    return this.#operation(["prepared"], async () => {
      if (!hex(preparationSha256) || !this.#preparation) throw new NativeV2SessionError("invalid_confirmation", "not-attempted");
      const reply = await this.#send({ kind: "commit", preparationSha256 });
      if (reply.status === "rejected" && reply.code === "confirmation_mismatch" && reply.state === "cancelled" &&
          reply.data === null && preparationSha256 !== this.#preparation.preparationSha256) {
        this.#phase = "cancelled"; this.#preparation = null;
        return Object.freeze({ status: "rejected" as const, code: "confirmation_mismatch" as const });
      }
      if (preparationSha256 !== this.#preparation.preparationSha256) protocol("unexpected_confirmation");
      this.#preparation = null;
      return this.#projection(reply, "running");
    });
  }
  cancel(): Promise<Readonly<{ temporaryStoreRemoved: true }>> {
    return this.#operation(["prepared"], async () => {
      const raw = record(this.#expect(await this.#send({ kind: "cancel" }), "cancelled"), ["temporaryStoreRemoved"]);
      if (raw.temporaryStoreRemoved !== true) protocol();
      this.#preparation = null; return Object.freeze({ temporaryStoreRemoved: true });
    });
  }
  inspect(): Promise<NativeV2SessionProjection> {
    return this.#operation(["running", "stopped"], async () => {
      const phase = this.#phase;
      return this.#projection(await this.#send({ kind: "inspect" }), phase);
    });
  }
  readEvents(cursor: NativeV2EventCursor): Promise<NativeV2EventPageResult> {
    return this.#operation(["running","stopped"], async () => {
      // Copy exactly the allowed primitives before awaiting. No arbitrary
      // keys/paths, no live cursor authority, never silently rebase.
      const keys=["snapshotRevision","snapshotHeadSha256","afterRevision","afterHeadSha256","limit"] as const;
      let fields: NativeV2EventCursor;
      try {
        if (!cursor || typeof cursor!=="object" || Array.isArray(cursor) || Reflect.ownKeys(cursor).length!==keys.length) throw Error();
        fields=Object.fromEntries(keys.map(key=>{
          const descriptor=Object.getOwnPropertyDescriptor(cursor,key);
          if (!descriptor || !Object.hasOwn(descriptor,"value")) throw Error();
          return [key,descriptor.value];
        })) as NativeV2EventCursor;
      } catch { throw new NativeV2SessionError("invalid_cursor","not-attempted"); }
      const {snapshotRevision,snapshotHeadSha256,afterRevision,afterHeadSha256,limit}=fields;
      if (!integer(snapshotRevision) || !hex(snapshotHeadSha256) || !integer(afterRevision) ||
        afterRevision>snapshotRevision || !hex(afterHeadSha256) || !Number.isInteger(limit) || limit<1 || limit>8) {
        throw new NativeV2SessionError("invalid_cursor","not-attempted");
      }
      const phase=this.#phase;
      const reply=await this.#send({kind:"read_events",snapshotRevision,snapshotHeadSha256,afterRevision,afterHeadSha256,limit});
      const snapshotMatches=snapshotRevision===this.#revision && snapshotHeadSha256===this.#head;
      const hashAt=(revision:number)=>{
        let head=PLAN as string;
        for (const event of this.#events.slice(0,revision)) head=sha("pi-team-v2-event-chain\0"+head+JSON.stringify(event));
        return head;
      };
      const expectedReject = !snapshotMatches ? "snapshot_changed" :
        hashAt(afterRevision)!==afterHeadSha256 ? "cursor_mismatch" : null;
      if (expectedReject) {
        if (reply.status!=="rejected" || reply.state!==phase || reply.code!==expectedReject || reply.data!==null) protocol("cursor_reply_mismatch");
        return Object.freeze({status:"rejected" as const,code:expectedReject});
      }
      const data=record(this.#expect(reply,phase),["pageJson"]);
      if (typeof data.pageJson!=="string" || Buffer.byteLength(data.pageJson)>8*1024) protocol("page_invalid");
      const next=Math.min(snapshotRevision,afterRevision+limit);
      const expected={
        schemaVersion:2 as const,kind:"synthetic-v2-event-page" as const,
        scope:{fixtureId:FIXTURE,teamId:TEAM,incarnationId:INC,planSha256:PLAN},
        snapshotRevision,snapshotHeadSha256,afterRevision,afterHeadSha256,
        nextRevision:next,nextHeadSha256:hashAt(next),hasMore:next<snapshotRevision,
        events:this.#events.slice(afterRevision,next),
        importAuthorized:false as const,executionAuthorized:false as const,
      };
      // Strict byte parity against independently verified command history:
      // duplicate/omitted/extra/changed events, keys, scope or prefix fail.
      if (data.pageJson!==JSON.stringify(expected)) protocol("page_evidence_mismatch");
      return freeze({status:"ready" as const,provenance:"native-rust-synthetic-event-page" as const,
        requestId:reply.requestId,binarySha256:this.binarySha256,page:expected});
    });
  }
  apply(step: Step, expectedRevision: number): Promise<NativeV2ApplyResult> {
    return this.#operation(["running"], async () => {
      const envelope = expectedEnvelope(step, expectedRevision);
      // Apply requires a second frame to verify its durable state. Ensure both
      // fit *before* sending, never return not-attempted after a real write.
      if (this.#seq >= MAX_SEQUENCE - 2) throw new NativeV2SessionError("frame_limit", "not-attempted");
      const reply = await this.#send({ kind: "apply", step, expectedRevision });
      if (reply.state !== "running") protocol("unexpected_actor_state");
      if (reply.status === "rejected" && reply.code === "domain_rejected") {
        const payload = record(reply.data, ["error"]);
        if (typeof payload.error !== "string" || !DOMAIN_ERRORS.has(payload.error)) protocol();
        const projection = await this.#projection(await this.#send({ kind: "inspect" }), "running");
        return Object.freeze({ status: "rejected" as const, code: "domain_rejected" as const, error: payload.error, projection });
      }
      const out = record(this.#expect(reply, "running"), ["outcome", "revision", "commandId"]);
      if (out.commandId !== envelope.commandId || !integer(out.revision)) protocol("command_id_mismatch");
      const previous = this.#events.find(event => event.envelope.commandId === envelope.commandId);
      if (out.outcome === "duplicate") {
        if (!previous || previous.revision !== out.revision || JSON.stringify(previous.envelope) !== JSON.stringify(envelope)) protocol("duplicate_mismatch");
        const projection = await this.#projection(await this.#send({ kind: "inspect" }), "running");
        return Object.freeze({ status: "duplicate" as const, revision: out.revision, commandId: envelope.commandId, projection });
      }
      if (out.outcome !== "applied" || previous || expectedRevision !== this.#revision || out.revision !== this.#revision + 1) protocol("revision_mismatch");
      const event = { revision: out.revision, envelope };
      const expectedHead = sha("pi-team-v2-event-chain\0" + this.#head + JSON.stringify(event));
      const projection = await this.#projection(await this.#send({ kind: "inspect" }), "running", event.revision, expectedHead);
      if (JSON.stringify(projection.receipt.events) !== JSON.stringify([...this.#events, event])) protocol("event_history_mismatch");
      this.#events.push(event); this.#revision = event.revision; this.#head = expectedHead;
      return Object.freeze({ status: "applied" as const, revision: out.revision, commandId: envelope.commandId, projection });
    });
  }
  stop(): Promise<NativeV2SessionProjection> {
    return this.#operation(["running"], async () => this.#projection(await this.#send({ kind: "stop" }), "stopped"));
  }
  resume(revision: number, headSha256: string): Promise<NativeV2SessionProjection | Rejected> {
    return this.#operation(["stopped"], async () => {
      if (!integer(revision) || !hex(headSha256)) throw new NativeV2SessionError("invalid_checkpoint", "not-attempted");
      const reply = await this.#send({ kind: "resume", revision, headSha256 });
      const expected = revision === this.#revision && headSha256 === this.#head;
      if (!expected && reply.status === "rejected" && reply.code === "checkpoint_mismatch" && reply.state === "stopped" && reply.data === null) {
        return Object.freeze({ status: "rejected" as const, code: "checkpoint_mismatch" as const });
      }
      if (!expected) protocol("unexpected_checkpoint");
      return this.#projection(reply, "running");
    });
  }
  shutdown(): Promise<Closure> {
    return this.#operation(["fresh", "prepared", "running", "stopped", "cancelled"], async () => {
      const data = record(this.#expect(await this.#send({ kind: "shutdown" }), "closed"), ["temporaryStoreRemoved"]);
      if (data.temporaryStoreRemoved !== true) protocol("cleanup_unverified");
      if (!await this.#waitReaped() || this.#exit?.code !== 0 || this.#exit.signal !== null) protocol("exit_unverified");
      const closure = await this.#terminate();
      if (!closure.temporaryRootRemoved) protocol("cleanup_unverified");
      return closure;
    });
  }
}
export type NativeV2Session = Pick<SyntheticNativeSession, "binarySha256" | "phase" | "prepare" | "commit" | "cancel" | "apply" | "inspect" | "readEvents" | "stop" | "resume" | "shutdown" | "dispose">;

/** Explicit trusted developer/test opt-in. No production route, path, command
 * runner injection, environment inheritance, or automatic fallback. */
export async function openSyntheticNativeV2Session(): Promise<NativeV2Session> {
  if (process.platform !== "linux" || (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test") ||
      process.env.PI_INDEPENDENT_V2_SESSION_BRIDGE !== "1") throw new NativeV2SessionError("disabled", "not-attempted");
  let artifact: Awaited<ReturnType<typeof fixedArtifact>>;
  try { artifact = await fixedArtifact(); } catch { throw new NativeV2SessionError("artifact_unavailable", "not-attempted"); }
  let scratch: Scratch | undefined;
  let spawned: ChildProcessWithoutNullStreams | undefined;
  try {
    scratch = await createScratch();
    // libuv duplicates inherited fd into child's slot 3 before exec. This
    // selects the already-open exact file, not a later mutable pathname. No
    // path fallback if /proc is unavailable. Dev integrity only, not signed.
    const child = spawned = spawn("/proc/self/fd/3", ["--synthetic-fixture"], {
      cwd: scratch.path, env: { TMPDIR: scratch.path, LANG: "C", NODE_ENV: "test" },
      shell: false, stdio: ["pipe", "pipe", "pipe", artifact.handle.fd],
    }) as ChildProcessWithoutNullStreams;
    return new SyntheticNativeSession(child, scratch, artifact.digest);
  } catch {
    // Even a construction failure after spawn must not delete a live child's
    // scratch. Kill and observe exit before bounded empty-directory cleanup.
    if (spawned) {
      spawned.on("error", () => {});
      try { spawned.kill("SIGKILL"); } catch { /* verify below */ }
      const deadline = performance.now() + REAP_MS;
      while (spawned.pid && spawned.exitCode === null && spawned.signalCode === null && performance.now() < deadline)
        await new Promise<void>(r => setTimeout(r, 20));
      const reaped = !spawned.pid || spawned.exitCode !== null || spawned.signalCode !== null;
      const temporaryRootRemoved = scratch ? await removeEmptyScratch(scratch, reaped) : false;
      throw new NativeV2SessionError("spawn_unavailable", "unknown", Object.freeze({ reaped, temporaryRootRemoved }));
    }
    if (scratch) await removeEmptyScratch(scratch, true);
    throw new NativeV2SessionError("spawn_unavailable", "not-attempted");
  } finally { await artifact.handle.close().catch(() => {}); }
}
