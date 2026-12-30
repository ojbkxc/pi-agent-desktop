import { isRuntimeDependencySettled } from "./team-contract/runtime-dependency-settlement";
import { matchesAssignmentCustody, validAssignmentCustody, type AssignmentCustody } from "./team-engine/assignmentCustody";
import type { ObservedAssignmentCustody } from "./team-engine/assignmentCustodyScope";
/**
 * 工单首次分配 / 改派编排（#54，服务端可测核心）。
 *
 * 数据层事实（实现依据，勿凭印象改动）：
 * - 内建 team-engine 的列表级锁与票锁顺序一致，桌面先持列表锁再取**同路径票锁**：`tickets/<id>.json.lock`（proper-lockfile，
 *   选项照 teamTickets.js:127-133：retries {10, 5ms, 100ms}，先 wx 落空占位）——与
 *   pi-team 的 withTicketLock 跨进程互斥。
 * - writeTicket 每次写都 `ticketSchema.parse`（teamTickets.js:98）：非 schema 字段被
 *   strip；setAssignmentStatus 的 result 参数会覆盖 result ⇒ **assignment.result 不是
 *   可靠的幂等标记**。调度指纹/回执存独立 sidecar `tickets/<id>.dispatch.json`
 *   （同一票锁保护，pi-team 不读不写它），**按 clientRequestId 多记录键控**——同票
 *   先后两次调度（assign A → reassign B）各留各的记录，旧 clientRequestId 重试仍能
 *   精确复用，不重新 send、不新建 assignment。
 * - assignment 三态 {pending, running, ended}；ticket 二态 {open, ended}。
 * - setAssignmentStatus 不能换 assignee ⇒ 「改派」= 结束旧 assignment + 新建。
 *
 * 幂等边界（如实，不宣称 exactly-once）：两段临界区——段一先写 prepared 意图，
 * 再写归属、最后写 outcome="pending-send" 后出锁；段二（短票锁）只回写对应 clientRequestId 的 outcome，
 * prepared 只允许同请求精确匹配写入前/后票面时恢复；不自动重试，不覆盖外部变更。
 * 不触碰 assignment 业务字段。pending-send 可能是在途，也可能是崩溃后回执缺失：
 * 两者都须人工核对，不能凭 pending 归属重投。只有总线明确拒投且仍 pending 才能手动重试。
 */

import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, writeFile, readdir, lstat, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { constants, type BigIntStats } from "node:fs";
import { getTeamDir } from "./team-engine/teamHelpers";
import { withTicketsListLock, bumpTicketsRevision, safeParseTicket } from "./team-engine/teamTickets";
import * as lockfile from "proper-lockfile";

const TICKET_LOCK_RETRIES = { retries: 10, minTimeout: 5, maxTimeout: 100 } as const;
/** Windows rename 瞬时错误（杀软/索引器顶句柄）的有界退避上限。 */
const RENAME_RETRY_MAX_ATTEMPTS = 23;

/**
 * 票文件的桌面浅写：原样序列化（**不 schema.parse**——上游 writeTicket 的 parse 会
 * strip 未知字段，桌面只改既有字段、不引入新字段，浅写保留 pi-team 落盘的一切）。
 * 随机临时文件 + rename 原子替换，Windows 瞬时错误有界退避（与 config 写同口径）。
 */
async function writeTicketShallow(path: string, ticket: Record<string, unknown>, guard?: () => Promise<void>): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  if (guard) await guard();
  await writeFile(temp, `${JSON.stringify(ticket, null, 2)}\n`, "utf8");
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (guard) await guard();
      try {
        await rename(temp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const transient = code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (attempt >= RENAME_RETRY_MAX_ATTEMPTS || !transient) throw error;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.min(25 * 2 ** attempt, 500));
        });
      }
    }
  } catch (error) {
    const { unlink } = await import("node:fs/promises");
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** 409 语义的拒绝（route 直接转 409 + message）。 */
export class AssignmentConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssignmentConflictError";
  }
}

export class AssignmentScopeConflict extends AssignmentConflictError {
  readonly code = "team_scope_changed";
  constructor() { super("团队或派活对象身份已变化，请刷新核对，未自动重发。"); this.name = "AssignmentScopeConflict"; }
}

/** Runtime controls forbid a new effect without invalidating a known receipt. */
export class AssignmentRuntimeBlocked extends AssignmentConflictError {
  readonly code = "assignment_runtime_blocked";
  constructor() { super("团队运行时已暂停、正在变更或无法确认，未发出新派活。请核对运行时状态。"); this.name = "AssignmentRuntimeBlocked"; }
}

export interface AssignmentScopeRecord {
  incarnationId: string;
  leadSessionId: string;
  planId: string;
  memberId: string;
  expectedSessionId: string | null;
  generation: number | null;
  origin: "config" | "plan";
  joinedAt: number;
}
function validScopeRecord(scope: unknown): scope is AssignmentScopeRecord {
  if (!scope || typeof scope !== "object") return false;
  const r=scope as Partial<AssignmentScopeRecord>;
  return [r.incarnationId,r.leadSessionId,r.planId,r.memberId].every(v=>typeof v==="string"&&!!v) &&
    (r.expectedSessionId===null || (typeof r.expectedSessionId==="string"&&!!r.expectedSessionId)) &&
    (r.generation===null || (Number.isSafeInteger(r.generation)&&r.generation!>=0)) &&
    (r.origin==="config"||r.origin==="plan") && Number.isFinite(r.joinedAt);
}
function sameScope(a: AssignmentScopeRecord|undefined,b: AssignmentScopeRecord|undefined, requireGeneration: boolean): boolean {
  if (!a||!b)return a===b;
  return a.incarnationId===b.incarnationId && a.leadSessionId===b.leadSessionId &&
    a.planId===b.planId && a.memberId===b.memberId && a.expectedSessionId===b.expectedSessionId &&
    a.origin===b.origin && a.joinedAt===b.joinedAt && (!requireGeneration || a.generation===b.generation);
}

/** 票/成员不存在的 404 语义。 */
export class AssignmentNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssignmentNotFoundError";
  }
}

/** sidecar 的单条调度记录（按 clientRequestId 键控多记录）。 */
export interface DispatchRecord {
  clientRequestId: string;
  scope?: AssignmentScopeRecord;
  custody?: AssignmentCustody;
  recoverCustody?: true;
  action: "assign" | "reassign";
  ticketId: string;
  assignmentId: string;
  toMember: string;
  /** 改派时为被结束的旧 assignment id；首次分配为 ""。 */
  replacedAssignmentId: string;
  /** 指纹：规范化 note（去首尾空白，空串归一）+ expectedUpdatedAt；重试精确全等。 */
  note: string;
  expectedUpdatedAt: number | null;
  /** pending-send=已建归属未确认投递；其余为 bus 回执（injected/woken/revived/buffered/failed）。 */
  outcome: string;
  /** Before any ticket rewrite, record the exact before/after fingerprints and times. */
  prepared?: { before: string; after: string; assignedAt: number; replacedAt: number | null };
  error?: string;
}

export interface DispatchSidecar {
  records: DispatchRecord[];
}

/** ticketId 必须能安全当文件名（防路径穿越）。 */
export function isValidTicketId(ticketId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(ticketId) && !ticketId.includes("..");
}

function normalizeNote(note: string | undefined): string {
  return (note ?? "").trim();
}

function ticketPaths(teamDir: string, ticketId: string): { ticket: string; lock: string; sidecar: string } {
  const ticket = join(teamDir, "tickets", `${ticketId}.json`);
  return { ticket, lock: `${ticket}.lock`, sidecar: join(teamDir, "tickets", `${ticketId}.dispatch.json`) };
}

async function readTicketFile(path: string): Promise<Record<string, unknown> | null> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const ticket = JSON.parse(text);
    if (ticket && typeof ticket === "object" && !Array.isArray(ticket)) return ticket;
  } catch { /* malformed files are not missing tickets */ }
  throw new AssignmentConflictError("工单记录损坏，未派发。");
}

const busOutcomes = new Set(["injected", "woken", "revived", "buffered", "failed"]);

async function readSidecar(path: string, ticketId: string): Promise<DispatchSidecar> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: [] };
    throw error;
  }
  let decoded: unknown;
  try { decoded = JSON.parse(text); } catch { throw new AssignmentConflictError("工单的调度记录损坏或不一致。请核对记录后再派发。"); }
  return parseDispatchSidecar(decoded,ticketId);
}

/** No ticket lock is acquired during a mailbox/host effect. A bounded
 * observational fence checks both original durable records before each
 * effect, not after a potentially successful host wake. */
async function readEffectSnapshot(path:string) {
  const fingerprint=(stat:BigIntStats)=>[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
  const before=await lstat(path,{bigint:true});
  if(!before.isFile()||before.nlink!==BigInt(1)||before.size>BigInt(4*1024*1024))throw uncertain();
  const expected=fingerprint(before),handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  let value:unknown;
  try{
    if(fingerprint(await handle.stat({bigint:true}))!==expected)throw uncertain();
    const bytes=Buffer.alloc(Number(before.size));
    let offset=0;
    while(offset<bytes.length){
      const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
      if(!bytesRead)throw uncertain();
      offset+=bytesRead;
    }
    if(fingerprint(await handle.stat({bigint:true}))!==expected)throw uncertain();
    value=JSON.parse(bytes.toString("utf8"));
  }finally{await handle.close();}
  const verify=async()=>{if(fingerprint(await lstat(path,{bigint:true}))!==expected)throw uncertain();};
  await verify();
  return {value,verify};
}
function createDispatchEffectGuard(
  deps:DispatchAssignmentDeps,input:DispatchAssignmentInput,assignment:DispatchAssignmentResult["assignment"],
){
  const paths=ticketPaths(deps.teamDir,input.ticketId);
  type Snapshot=Awaited<ReturnType<typeof readEffectSnapshot>>;
  let verified:{ticket:Snapshot;sidecar:Snapshot}|undefined;
  const current=async(path:string,previous?:Snapshot)=>{
    if(previous){
      try{await previous.verify();return previous;}catch{/* Changed: inspect a fresh bounded snapshot. */}
    }
    return readEffectSnapshot(path);
  };
  return async()=>{
  const [ticket,sidecar]=await Promise.all([current(paths.ticket,verified?.ticket),current(paths.sidecar,verified?.sidecar)]);
  if(verified?.ticket===ticket&&verified.sidecar===sidecar){
    // Exact fingerprints were observed again, and this immutable pair
    // already passed semantic checks for this one operation.
    await ticket.verify();await sidecar.verify();return;
  }
  const parsed=safeParseTicket(ticket.value),journal=parseDispatchSidecar(sidecar.value,input.ticketId);
  const record=journal.records.find(row=>row.clientRequestId===input.clientRequestId);
  if(!parsed.success||parsed.data.id!==input.ticketId||parsed.data.teamName!==deps.rawTeamName||parsed.data.status!=="open"
    ||!record||record.outcome!=="pending-send"||record.assignmentId!==assignment.id||record.toMember!==input.toMember
    ||!sameScope(record.scope,deps.scope,true)||record.recoverCustody!==input.recoverCustody||record.action!==input.action
    ||record.note!==normalizeNote(input.note)||record.replacedAssignmentId!==(input.action==="reassign"?input.assignmentId??"":"")
    ||record.expectedUpdatedAt!==(input.action==="reassign"?input.expectedUpdatedAt??null:null)
    ||journal.records.some(row=>row!==record&&(row.outcome==="pending-send"||row.outcome==="prepared")))throw uncertain();
  const existing=parsed.data.assignments.filter(item=>item.id===assignment.id);
  if(existing.length!==1||existing[0].assignee!==assignment.assignee||existing[0].status!=="pending"
    ||existing[0].updatedAt!==assignment.updatedAt
    ||parsed.data.assignments.some(item=>item.id!==assignment.id&&item.status!=="ended")
    ||JSON.stringify(existing[0].custody)!==JSON.stringify(record.custody))throw uncertain();
  await ticket.verify();await sidecar.verify();
  verified={ticket,sidecar};
  };
}

/** Same strict record decoder for the writer and bounded read-only evidence. */
export function parseDispatchSidecar(decoded: unknown,ticketId:string): DispatchSidecar {
  const invalid = () => new AssignmentConflictError("工单的调度记录损坏或不一致。请核对记录后再派发。");
  const data=decoded as DispatchSidecar;
  if (!Array.isArray(data?.records)) throw invalid();
  const ids = new Set<string>();
  for (const r of data.records) {
    if (!r || typeof r !== "object" || typeof r.clientRequestId !== "string" || !r.clientRequestId ||
        ids.has(r.clientRequestId) || r.ticketId !== ticketId ||
        typeof r.assignmentId !== "string" || !r.assignmentId ||
        typeof r.toMember !== "string" || !r.toMember || typeof r.note !== "string" ||
        !(r.action === "assign" && r.replacedAssignmentId === "" && r.expectedUpdatedAt === null ||
          r.action === "reassign" && typeof r.replacedAssignmentId === "string" && r.replacedAssignmentId &&
            Number.isFinite(r.expectedUpdatedAt)) ||
        !(r.outcome === "prepared" || r.outcome === "pending-send" || busOutcomes.has(r.outcome)) ||
        (r.outcome === "prepared" && (!r.prepared ||
          typeof r.prepared.before !== "string" || typeof r.prepared.after !== "string" ||
          !/^[a-f0-9]{64}$/.test(r.prepared.before) || !/^[a-f0-9]{64}$/.test(r.prepared.after) ||
          r.prepared.before === r.prepared.after || !Number.isFinite(r.prepared.assignedAt) ||
          !(r.action === "assign" ? r.prepared.replacedAt === null : Number.isFinite(r.prepared.replacedAt)))) ||
        (r.outcome !== "prepared" && r.prepared !== undefined) ||
        (r.error !== undefined && typeof r.error !== "string") ||
        (r.scope !== undefined && !validScopeRecord(r.scope)) ||
        (r.custody !== undefined && !validAssignmentCustody(r.custody)) ||
        (r.recoverCustody !== undefined && (r.recoverCustody!==true || r.action!=="reassign" || !r.scope || !r.custody?.executionId))) throw invalid();
    ids.add(r.clientRequestId);
  }
  if (data.records.filter((r) => r.outcome === "prepared").length > 1) throw invalid();
  return data;
}

export class AssignmentDeliveryUncertain extends AssignmentConflictError {
  readonly code = "assignment_delivery_uncertain";
  constructor() {
    super("工单归属已登记，投递在途或结果未知；请核对接手成员的收件箱与工单状态，不会自动重发。");
    this.name = "AssignmentDeliveryUncertain";
  }
}
const uncertain = () => new AssignmentDeliveryUncertain();

async function writeSidecar(path: string, sidecar: DispatchSidecar, guard?: () => Promise<void>): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    if (guard) await guard();
    await writeFile(temp, `${JSON.stringify(sidecar, null, 2)}\n`, "utf8");
    if (guard) await guard();
    await rename(temp, path);
  } finally {
    const { unlink } = await import("node:fs/promises");
    await unlink(temp).catch(() => undefined);
  }
}

/**
 * 持票锁执行（proper-lockfile 同路径锁 `tickets/<id>.json.lock`）。
 *
 * **不预写 `{}` 占位**（#54 复核第15项返工）：pi-team 的 withTicketLock 先 wx 落空
 * 占位是因为它对「不存在的票」要 createTicket；桌面这边锁前已由 readTicketFile 判
 * 404，预写会让不存在票残留一个 `{}` 文件——既把本应 404 的请求变成 409「不属于
 * 团队」（{} 无 teamName），又在 tickets 目录留下垃圾。proper-lockfile 的锁文件是
 * 独立的 `.lock` 路径，不要求目标文件存在，直接锁即可；目标文件存在性交给锁内
 * readTicketFile 判定（返回 null ⇒ 404）。
 */
export async function withTicketLock<T>(teamDir: string, ticketId: string, run: () => Promise<T>, guard?: () => Promise<void>): Promise<T> {
  const { ticket, lock } = ticketPaths(teamDir, ticketId);
  if (guard) await guard();
  const release = await lockfile.lock(ticket, {
    lockfilePath: lock,
    realpath: false,
    retries: { ...TICKET_LOCK_RETRIES },
  });
  try {
    if (guard) await guard();
    return await run();
  } finally {
    await release().catch(() => undefined);
  }
}

export interface DispatchAssignmentDeps {
  /** 团队目录（route 用 teamDirFor 装配）。 */
  teamDir: string;
  /** 原始团队名（ticket.teamName 归属核对 + bus ctx）。 */
  rawTeamName: string;
  /** Optional HTTP admission guard; bare legacy library callers remain compatible. */
  scope?: AssignmentScopeRecord;
  assertScope?(phase: "effect" | "receipt"): Promise<void>;
  /** Only observe original actual target while preparing a new record. */
  observeCustody?(): Promise<ObservedAssignmentCustody>;
  /**
   * config 名册成员名。⚠️ 这只是 route 调用时刻的快照；队列/票锁可能让它过期。
   * 判定 toMember 是否在名册时**优先用 `roster()` 在票锁内重读**（lead 复核），
   * 本字段仅作 roster() 缺省时的回退（测试便利）。
   */
  memberNames: readonly string[];
  /**
   * 票锁内重读名册（route 注入 readTeamConfigSnapshot）。返回 null = 团队消失/损坏
   * => 派发中止（**不回退快照**）；未注入（纯单测）才回退 memberNames。
   */
  roster?(deps: { teamDir: string; rawTeamName: string }): Promise<{ names: readonly string[] } | null>;
  now(): number;
  uuid(): string;
  /**
   * bus.send 的桌面装配（route 注入：getBus(rawName, 完整 BusContext) + from:"human"）。
   * 返回 receipt.outcome（injected/woken/revived/buffered/failed）。
   */
  send(to: string, body: string, summary: string, assertAssignmentCurrent: () => Promise<void>): Promise<{ outcome: string; error?: string }>;
}

export interface DispatchAssignmentInput {
  action: "assign" | "reassign";
  recoverCustody?: true;
  clientRequestId: string;
  ticketId: string;
  /** 改派时必填（被结束的旧 assignment）。 */
  assignmentId?: string;
  toMember: string;
  note?: string;
  /** 改派时必填（旧 assignment.updatedAt 的前置代际）。 */
  expectedUpdatedAt?: number;
}

export interface DispatchAssignmentResult {
  ok: boolean;
  ticketId: string;
  assignment: { id: string; assignee: string; status: string; updatedAt: number };
  delivery: { to: string; outcome: string; error?: string } | { to: string; skipped: "already-delivered" };
  warnings: string[];
}

/** 段一/段二共享的票面 assignment 形态（结构化访问 pi-team 落盘）。 */
interface TicketAssignmentView {
  id: string;
  assignee: string;
  status: string;
  updatedAt: number;
  raw: Record<string, unknown>;
}

function assignmentViews(ticket: Record<string, unknown>): TicketAssignmentView[] {
  const assignments = ticket.assignments;
  const invalid = () => new AssignmentConflictError("工单归属记录损坏或不一致，未派发。");
  if (!Array.isArray(assignments)) throw invalid();
  const ids = new Set<string>();
  return assignments.map((item) => {
    if (!item || typeof item !== "object") throw invalid();
    const raw = item as Record<string, unknown>;
    if (typeof raw.id !== "string" || !raw.id || ids.has(raw.id) ||
        typeof raw.assignee !== "string" || !raw.assignee ||
        (raw.status !== "pending" && raw.status !== "running" && raw.status !== "ended") ||
        typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) throw invalid();
    ids.add(raw.id);
    return { id: raw.id, assignee: raw.assignee, status: raw.status, updatedAt: raw.updatedAt, raw };
  });
}

function ticketFingerprint(ticket: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(ticket)).digest("hex");
}

export class AssignmentCustodyRecoveryConflict extends AssignmentConflictError {
  readonly code = "assignment_custody_recovery_conflict";
  constructor() { super("原派活或当前执行归属不足以确认恢复，请人工核对。不会自动重发。"); }
}
export function canRecoverCustody(old:unknown,current:unknown):boolean {
  if(!validAssignmentCustody(current)||!current.executionId)return false;
  if(old===undefined)return true; // explicitly reviewed legacy unbound, never auto adopted
  if(!validAssignmentCustody(old)||matchesAssignmentCustody(old,current))return false;
  return old.scopeSha256!==current.scopeSha256||old.sessionId!==current.sessionId||
    (old.executionId!==null&&old.executionId!==current.executionId);
}

function applyPrepared(ticket: Record<string, unknown>, record: DispatchRecord, assignedAt: number, replacedAt: number | null) {
  const views = assignmentViews(ticket);
  if (views.some((view) => view.id === record.assignmentId)) throw new AssignmentConflictError("派单标识冲突。");
  if (record.action === "reassign") {
    const target = views.find((view) => view.id === record.replacedAssignmentId);
    if (!target || target.status !== "pending" || target.updatedAt !== record.expectedUpdatedAt ||
        (record.recoverCustody ? target.assignee!==record.toMember || !canRecoverCustody(target.raw.custody,record.custody)
          : target.assignee===record.toMember) || replacedAt === null ||
        views.some((view) => view.id !== target.id && view.status !== "ended")) throw preparedConflict();
    target.raw.status = "ended";
    target.raw.outcome = "cancelled";
    target.raw.result = record.note || `改派至 ${record.toMember}（Pi Web 人工调度）`;
    target.raw.updatedAt = replacedAt;
  } else if (views.some((view) => view.status !== "ended")) {
    throw preparedConflict();
  }
  ticket.updatedAt = assignedAt;
  ticket.assignments = [...(ticket.assignments as unknown[]), {
    id: record.assignmentId, assignee: record.toMember, status: "pending", createdAt: assignedAt, updatedAt: assignedAt,
    ...(record.custody ? {custody:record.custody} : {}),
  }];
}

const preparedConflict = () => new AssignmentConflictError(
  "存在未完成的工单归属写入。请使用原请求核对；工单已变化时必须人工处理，不会自动派发。",
);

/** Use the same dependency and running-member gate as claimTicket. Never infer
 * a free slot from a partial/corrupt inventory. The caller holds the list lock. */
async function verifyDispatchEligibility(teamDir: string, ticket: Record<string, unknown>, toMember: string): Promise<void> {
  const dir = join(teamDir, "tickets");
  const targets = new Map<string, Record<string, unknown>>();
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".json") || name.startsWith(".") || name.endsWith(".dispatch.json")) continue;
    const raw = await readTicketFile(join(dir, name));
    if (!raw || raw.id !== name.slice(0, -5) || raw.teamName !== ticket.teamName || !safeParseTicket(raw).success ||
        (raw.dependsOn !== undefined && (!Array.isArray(raw.dependsOn) || raw.dependsOn.some((id) => typeof id !== "string" || !id)))) {
      throw new AssignmentConflictError("工单列表不可完整读取，未派发。");
    }
    assignmentViews(raw);
    targets.set(String(raw.id), raw);
  }
  const parsed = safeParseTicket(ticket);
  if (!parsed.success) throw new AssignmentConflictError("工单记录损坏，未派发。");
  if (parsed.data.dependsOn.some((id) => !isRuntimeDependencySettled(targets.get(id)))) {
    throw new AssignmentConflictError("工单仍有未完成的依赖，未派发。");
  }
  for (const [id, other] of targets) {
    if (id !== ticket.id && other.status === "open" &&
        assignmentViews(other).some((a) => a.assignee === toMember && a.status === "running")) {
      throw new AssignmentConflictError("接手成员正在执行其他未结束工单，未派发。");
    }
  }
}

async function finishPrepared(
  paths: ReturnType<typeof ticketPaths>,
  ticket: Record<string, unknown>, sidecar: DispatchSidecar, record: DispatchRecord,
  guard?: () => Promise<void>,
): Promise<TicketAssignmentView> {
  const prepared = record.prepared;
  if (!prepared || record.outcome !== "prepared") throw preparedConflict();
  const current = ticketFingerprint(ticket);
  if (current === prepared.before) {
    applyPrepared(ticket, record, prepared.assignedAt, prepared.replacedAt);
    if (ticketFingerprint(ticket) !== prepared.after) throw preparedConflict();
    // Reserve a monotonic list revision before exposing the new ticket; if a write fails
    // the unused revision is harmless, unlike exposing a new ticket under the old revision.
    if (guard) await guard();
    await bumpTicketsRevision(String(ticket.teamName), guard);
    await writeTicketShallow(paths.ticket, ticket, guard);
  } else if (current !== prepared.after) {
    throw preparedConflict();
  }
  const existing = assignmentViews(ticket).find((v) => v.id === record.assignmentId);
  if (!existing || existing.assignee !== record.toMember || existing.status !== "pending" ||
      existing.updatedAt !== prepared.assignedAt) throw preparedConflict();
  // Until this marker is committed, bus delivery is impossible in this protocol.
  record.outcome = "pending-send";
  delete record.prepared;
  await writeSidecar(paths.sidecar, sidecar, guard);
  return existing;
}

async function stagePrepared(
  paths: ReturnType<typeof ticketPaths>,
  ticket: Record<string, unknown>, sidecar: DispatchSidecar, record: DispatchRecord,
  assignedAt: number, replacedAt: number | null, guard?: () => Promise<void>,
): Promise<TicketAssignmentView> {
  const next = structuredClone(ticket);
  applyPrepared(next, record, assignedAt, replacedAt);
  record.prepared = { before: ticketFingerprint(ticket), after: ticketFingerprint(next), assignedAt, replacedAt };
  sidecar.records.push(record);
  await writeSidecar(paths.sidecar, sidecar, guard);
  return finishPrepared(paths, ticket, sidecar, record, guard);
}

/** 票主题的安全读取（落盘缺 subject 时回退票 id）。 */
function ticketSubject(ticket: Record<string, unknown>): string {
  return typeof ticket.subject === "string" && ticket.subject ? ticket.subject : String(ticket.id ?? "");
}

/**
 * 首次分配 / 改派：段一票锁内完成「复核 + 归属变更 + sidecar 记录」，锁外投递，
 * 段二短票锁回写 outcome。返回逐字段的交付结果（不吞错、不谎报已唤醒）。
 *
 * 外层再包 `enqueueTeamMutation("team:<dir>")`（lead 裁定）：同团队所有编排（config/
 * 成员/工单）共享一条队列；票锁只保护票临界区本身。
 */
export async function dispatchAssignment(deps: DispatchAssignmentDeps, input: DispatchAssignmentInput): Promise<DispatchAssignmentResult> {
  const { enqueueTeamMutation } = await import("./agent-teams-swimlane-store");
  return enqueueTeamMutation(`team:${deps.teamDir}`, () => dispatchAssignmentLocked(deps, input));
}

async function dispatchAssignmentLocked(deps: DispatchAssignmentDeps, input: DispatchAssignmentInput): Promise<DispatchAssignmentResult> {
  const clientRequestId = input.clientRequestId;
  const toMember = input.toMember;
  const note = normalizeNote(input.note);
  const isReassign = input.action === "reassign";

  const effectGuard = deps.assertScope ? () => deps.assertScope!("effect") : undefined;
  const receiptGuard = deps.assertScope ? () => deps.assertScope!("receipt") : undefined;
  if (receiptGuard) await receiptGuard();
  // 段一：票锁临界区。
  if (resolve(deps.teamDir) !== resolve(getTeamDir(deps.rawTeamName))) throw new AssignmentConflictError("工单目录与团队不一致");
  const lock = <T>(run: () => Promise<T>, guard = effectGuard): Promise<T> =>
    withTicketsListLock(deps.rawTeamName, () => withTicketLock(deps.teamDir, input.ticketId, run, guard), {guard});
  const staged = await lock(async () => {
    if (receiptGuard) await receiptGuard();
    const paths = ticketPaths(deps.teamDir, input.ticketId);
    const ticket = await readTicketFile(paths.ticket);
    if (!ticket) throw new AssignmentNotFoundError(`工单 ${input.ticketId} 不存在`);
    if (ticket.id !== input.ticketId) throw new AssignmentConflictError("工单标识与文件不一致，未派发。");
    if (ticket.teamName !== deps.rawTeamName) {
      throw new AssignmentConflictError(`工单 ${input.ticketId} 不属于团队「${deps.rawTeamName}」`);
    }
    if (!safeParseTicket(ticket).success) throw new AssignmentConflictError("工单归属记录损坏或不一致，未派发。");
    if (ticket.status !== "open") {
      throw new AssignmentConflictError(`工单 ${input.ticketId} 已结束（${ticket.status}），不能再派活`);
    }
    // toMember 校验前**在票锁内重读名册**（lead 复核：memberNames 是 route 快照，
    // 队列等待期间名册可能已变）。口径（lead 退回④）：deps.roster **已注入但返回
    // null（团队消失/损坏）=> 中止派发**——回退过期快照会把活派给已删成员造成孤儿；
    // 仅「未注入 roster（纯单测）」才回退 memberNames 快照。
    let currentNames: readonly string[];
    if (deps.roster) {
      const fresh = await deps.roster({ teamDir: deps.teamDir, rawTeamName: deps.rawTeamName });
      if (!fresh) {
        throw new AssignmentNotFoundError(`团队「${deps.rawTeamName}」的名册已不可读（可能已被移除），中止派发`);
      }
      currentNames = fresh.names;
    } else {
      currentNames = deps.memberNames;
    }
    if (!currentNames.includes(toMember)) {
      throw new AssignmentNotFoundError(`接手成员「${toMember}」不在团队名册中`);
    }

    const sidecar = await readSidecar(paths.sidecar, input.ticketId);
    const mine = sidecar.records.find((record) => record.clientRequestId === clientRequestId);
    if (sidecar.records.some((r) => r.outcome === "prepared" && r !== mine)) throw preparedConflict();
    if (mine) {
      // A legacy replay cannot consume a scoped receipt (or vice versa).
      // A delivered skip is read-only; an effect retry must additionally
      // match the admitted member generation.
      if (!sameScope(mine.scope, deps.scope, mine.outcome === "prepared" || mine.outcome === "failed")) throw new AssignmentScopeConflict();
      // 同 clientRequestId 重试：指纹精确全等（含规范化 note 与 expectedUpdatedAt）。
      const sameFingerprint =
        mine.action === input.action
        && mine.recoverCustody === input.recoverCustody
        && mine.ticketId === input.ticketId
        && (mine.replacedAssignmentId || "") === (isReassign ? input.assignmentId ?? "" : "")
        && mine.toMember === toMember
        && mine.note === note
        && mine.expectedUpdatedAt === (isReassign ? input.expectedUpdatedAt ?? null : null);
      if (!sameFingerprint) {
        throw new AssignmentConflictError(
          `clientRequestId "${clientRequestId}" 已用于同票的另一次调度（参数不同）。请换一个新的 clientRequestId。`,
        );
      }
      const originalCustodyGuard = async () => {
        await effectGuard?.();
        if (mine.custody) {
          const observed=await deps.observeCustody?.();
          if (!matchesAssignmentCustody(mine.custody,observed?.custody)) throw new AssignmentScopeConflict();
          await observed?.assertCurrent();
        }
      };
      if (mine.outcome === "prepared") {
        await originalCustodyGuard();
        await verifyDispatchEligibility(deps.teamDir, ticket, toMember);
        const existing = await finishPrepared(paths, ticket, sidecar, mine, originalCustodyGuard);
        return {
          kind: "dispatch" as const, assertCustody:originalCustodyGuard,custodyBound:!!mine.custody, subject: ticketSubject(ticket),
          assignment: { id: existing.id, assignee: existing.assignee, status: existing.status, updatedAt: existing.updatedAt },
        };
      }
      const existing = assignmentViews(ticket).find((view) => view.id === mine.assignmentId);
      if (!existing || existing.assignee !== mine.toMember ||
          (mine.custody !== undefined && JSON.stringify(existing.raw.custody)!==JSON.stringify(mine.custody))) {
        throw new AssignmentConflictError("调度记录与工单归属不一致，请人工核对。");
      }
      if (mine.outcome === "pending-send") throw uncertain();
      if (mine.outcome !== "failed") {
        // 已确认交付：不重新 send（防邮箱重复文本），返回既有 assignment。
        return {
          kind: "skip" as const,
          subject: ticketSubject(ticket),
          assignment: { id: existing.id, assignee: existing.assignee, status: existing.status, updatedAt: existing.updatedAt },
          outcome: mine.outcome,
        };
      }
      // 仅总线明确拒投时允许手工重试。
      // 重发前校验状态（对齐改派段的口径）：投递失败不代表成员没收到——崩溃窗口里
      // 邮箱可能已落盘并被领取执行。status 已不是 pending 时重发会造成重复投递：
      // running = 已领取在执行，ended/cancelled = 已完成，均拒绝。
      if (existing.status === "running") {
        throw new AssignmentConflictError(
          `该派活正在执行（running）——工单消息可能已送达并被领取。请等待完成，或先停止成员「${existing.assignee}」的当前执行再重发。`,
        );
      }
      if (existing.status !== "pending") {
        throw new AssignmentConflictError(`该派活已结束（${existing.status}），无需重发`);
      }
      // A legacy failed record cannot bypass another unresolved effect or
      // competing live assignment on this ticket.
      if(sidecar.records.some(row=>row!==mine&&row.outcome==="pending-send"))throw uncertain();
      if(assignmentViews(ticket).some(row=>row.id!==existing.id&&row.status!=="ended"))throw new AssignmentConflictError("工单存在其他未结束派活，禁止重新投递。");
      // 在释放票锁之前为本次重试占位；其他进程不能同时消费同一失败回执。
      await originalCustodyGuard();
      await verifyDispatchEligibility(deps.teamDir, ticket, toMember);
      mine.outcome = "pending-send";
      delete mine.error;
      await writeSidecar(paths.sidecar, sidecar, originalCustodyGuard);
      return {
        kind: "resend" as const,assertCustody:originalCustodyGuard,custodyBound:!!mine.custody,
        subject: ticketSubject(ticket),
        assignment: { id: existing.id, assignee: existing.assignee, status: existing.status, updatedAt: existing.updatedAt },
        record: mine,
      };
    }

    if (effectGuard) await effectGuard();
    if(sidecar.records.some(record=>record.outcome==="pending-send"))throw uncertain();
    if(input.recoverCustody && (!isReassign || !deps.scope || !deps.observeCustody))throw new AssignmentCustodyRecoveryConflict();
    await verifyDispatchEligibility(deps.teamDir, ticket, toMember);
    if (isReassign) {
      const views = assignmentViews(ticket);
      const target = views.find((view) => view.id === input.assignmentId);
      if (!target) throw new AssignmentNotFoundError(`assignment ${input.assignmentId} 不在工单 ${input.ticketId} 上`);
      if (sidecar.records.some((r) => r.assignmentId === target.id && r.outcome === "pending-send")) throw uncertain();
      if (target.status === "running") {
        throw new AssignmentConflictError(
          `旧派活正在执行（running），改派会造成双主。请先等它完成或停止成员「${target.assignee}」的当前执行，再改派。`,
        );
      }
      if (target.status !== "pending") {
        throw new AssignmentConflictError(`旧派活已结束（${target.status}），无需改派`);
      }
      if (input.recoverCustody ? target.assignee!==toMember : target.assignee===toMember) {
        throw new AssignmentCustodyRecoveryConflict();
      }
      if (typeof input.expectedUpdatedAt !== "number" || input.expectedUpdatedAt !== target.updatedAt) {
        throw new AssignmentConflictError(
          `工单已被他人更新（代际不匹配：期望 ${input.expectedUpdatedAt ?? "缺失"}，实际 ${target.updatedAt}）。请刷新后重试。`,
        );
      }
      const otherActive = views.filter((view) => view.id !== target.id && view.status !== "ended");
      if (otherActive.length > 0) {
        throw new AssignmentConflictError(
          `工单还有其它未结束的派活（${otherActive.map((view) => view.id).join("、")}），先处理它们再改派，避免多主。`,
        );
      }
      const observed = await deps.observeCustody?.();
      if(input.recoverCustody && (!observed || !["running","idle"].includes(observed.status??"") ||
        !canRecoverCustody(target.raw.custody,observed.custody)))throw new AssignmentCustodyRecoveryConflict();
      const custodyGuard = observed ? async()=>{ await effectGuard?.(); await observed.assertCurrent(); } : effectGuard;
      const replacedAt = deps.now();
      const assignmentId = `assign-${deps.uuid()}`;
      const now = deps.now();
      await stagePrepared(paths, ticket, sidecar, {
        clientRequestId, scope: deps.scope, custody:observed?.custody, recoverCustody:input.recoverCustody, action: "reassign", ticketId: input.ticketId,
        assignmentId, toMember, replacedAssignmentId: target.id, note,
        expectedUpdatedAt: input.expectedUpdatedAt ?? null, outcome: "prepared",
      }, now, replacedAt, custodyGuard);
      return {
        kind: "dispatch" as const,
        custodyBound:!!observed?.custody,assertCustody:custodyGuard,
        subject: ticketSubject(ticket),
        assignment: { id: assignmentId, assignee: toMember, status: "pending", updatedAt: now },
      };
    }

    // 首次分配：同票已有任一未 ended assignment ⇒ 409（防并行双派）。
    const views = assignmentViews(ticket);
    const active = views.filter((view) => view.status !== "ended");
    if (active.length > 0) {
      throw new AssignmentConflictError(
        `工单已有未结束的派活（${active.map((view) => view.id).join("、")}）。如需换人请走改派（提供 assignmentId）。`,
      );
    }
    const observed = await deps.observeCustody?.();
    const custodyGuard = observed ? async()=>{ await effectGuard?.(); await observed.assertCurrent(); } : effectGuard;
    const assignmentId = `assign-${deps.uuid()}`;
    const now = deps.now();
    await stagePrepared(paths, ticket, sidecar, {
      clientRequestId, scope: deps.scope, custody:observed?.custody, action: "assign", ticketId: input.ticketId,
      assignmentId, toMember, replacedAssignmentId: "", note,
      expectedUpdatedAt: null, outcome: "prepared",
    }, now, null, custodyGuard);
    return {
      kind: "dispatch" as const,
      custodyBound:!!observed?.custody,assertCustody:custodyGuard,
      subject: ticketSubject(ticket),
      assignment: { id: assignmentId, assignee: toMember, status: "pending", updatedAt: now },
    };
  }, receiptGuard);

  const warnings: string[] = [];

  if (staged.kind === "skip") {
    if (receiptGuard) await receiptGuard();
    return {
      ok: true,
      ticketId: input.ticketId,
      assignment: staged.assignment,
      delivery: { to: toMember, skipped: "already-delivered" },
      warnings,
    };
  }

  // 段一与段二之间：真投递（bus.send，from:"human" 由 route 装配）。
  const subject = staged.subject;
  const body = `[工单 ${input.ticketId}]（Pi Web 人工调度）工单「${subject}」已${isReassign ? "改派" : "分配"}给你${note ? `：${note}` : ""}。派活 ID：${staged.assignment.id}。${input.recoverCustody ? `旧派活 ${input.assignmentId} 已撤销，禁止续用。请只执行新的派活。` : ""}请用 team_ticket 查看该派活及当前归属后执行。`;
  let delivery: { outcome: string; error?: string };
  try {
    // Before entering the bus, verify even a genuinely unbound target's
    // original observation. The bus may legitimately instantiate a registry
    // for that target; only a bound live custody must survive every effect.
    if ("assertCustody" in staged) await staged.assertCustody?.();
    const checkTicketEffect=createDispatchEffectGuard(deps,input,staged.assignment);
    const assertAssignmentCurrent=async()=>{
      await effectGuard?.();
      if ("assertCustody" in staged && "custodyBound" in staged && staged.custodyBound) await staged.assertCustody?.();
      await checkTicketEffect();
    };
    await assertAssignmentCurrent();
    delivery = await deps.send(toMember, body, subject, assertAssignmentCurrent);
  } catch {
    // A thrown send may have persisted the message. Keep the durable pending marker.
    throw uncertain();
  }
  if (!delivery || !busOutcomes.has(delivery.outcome)) throw uncertain();
  const outcome = delivery.outcome;

  // Only the bus may inject a mailbox message and claim its read marker. A revived
  // or buffered receipt already means the message has been persisted; direct host
  // wake(body) here would leave that same message unread and deliver it twice.
  // Revived means ensureLive ran, not that the new session consumed this message.
  if (outcome === "buffered") {
    warnings.push("邮件已落盘，等待成员恢复后读取；未确认即时执行。");
  }

  if (deps.observeCustody && "custodyBound" in staged && !staged.custodyBound) {
    warnings.push("已记录归属，所属执行未确认；成员需负责人明确重新分配后才可推进。");
  }

  // 段二：短票锁回写 outcome. Any scope loss after potential delivery
  // leaves the pending receipt ambiguous; it cannot modify a replacement.
  try {
    if (receiptGuard) await receiptGuard();
    await lock(async () => {
      if (receiptGuard) await receiptGuard();
      const paths = ticketPaths(deps.teamDir, input.ticketId);
      const sidecar = await readSidecar(paths.sidecar, input.ticketId);
      const record = sidecar.records.find((item) => item.clientRequestId === clientRequestId);
      if (!record || record.outcome !== "pending-send" || record.assignmentId !== staged.assignment.id ||
          record.toMember !== toMember || !sameScope(record.scope, deps.scope, true)) throw uncertain();
      record.outcome = outcome;
      if (delivery.error) record.error = delivery.error;
      await writeSidecar(paths.sidecar, sidecar, receiptGuard);
    }, receiptGuard);
  } catch { throw uncertain(); }

  return {
    ok: true,
    ticketId: input.ticketId,
    assignment: staged.assignment,
    delivery: { to: toMember, outcome, ...(delivery.error ? { error: delivery.error } : {}) },
    warnings,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// route 侧装配（动态 import pi-team，纯测试路径不触达）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * bus.send 的桌面装配：完整 BusContext 照 pi-team envFor 形态（teamTools.js:105-115），
 * **getter 一律动态现取**（host/lifecycle 走 registry，不缓存实例——防 ensureLive 后
 * 打到旧实例）。self 用 "human"（pi-team constants.js:140 HUMAN_SENDER_NAME，根导出
 * 不含 constants，故字面量+注释钉口径）：人类优先跳过防抖立即 #flush，用户一键调度
 * 的唤醒不等价于 from:"team-lead" 的排队合并。
 */
export async function dispatchViaBus(
  teamDirName: string,
  rawTeamName: string,
  to: string,
  body: string,
  summary: string,
  guard?: { assertCurrent(phase: "effect" | "receipt"): Promise<void>; assertRuntimeCurrent?():Promise<void>;strictTarget: boolean; expectedSessionId?: string | null;
    expectedGeneration?: number | null; expectedStatus?: string | null },
  assertAssignmentCurrent?: () => Promise<void>,
): Promise<{ outcome: string; error?: string }> {
  const piTeam = await import("./team-engine");
  const bus = piTeam.getBus(rawTeamName, {
    host: () => piTeam.resolveTeamHost(),
    lifecycle: () => {
      const lifecycle = piTeam.getLifecycle(rawTeamName, piTeam.resolveTeamHost());
      return {
        get: (name: string) => lifecycle.get(name),
        ensureLive: (name: string) => lifecycle.ensureLive(name),
        markIdle: (name: string) => lifecycle.markIdle(name),
      };
    },
    teamName: () => rawTeamName,
    self: () => "human",
    members: () => piTeam.readMergedMemberNames(teamDirName),
  });
  const scopedGuard = guard && {
    ...guard,
    assertCurrent: async (phase: "effect" | "receipt") => {
      await guard.assertCurrent(phase);
      if(phase==="effect")await assertAssignmentCurrent?.();
      if (piTeam.peekBus(rawTeamName) !== bus) throw new AssignmentScopeConflict();
    },
  };
  const receipt = await bus.send({ from: "human", to, body, summary, ...(scopedGuard ? { guard: scopedGuard } : {}) });
  if (receipt.to !== to || !receipt.messageId || receipt.targets !== undefined) throw uncertain();
  return { outcome: receipt.outcome, ...(receipt.error ? { error: receipt.error } : {}) };
}
