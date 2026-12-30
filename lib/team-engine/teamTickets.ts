/**
 * 工单三段式（Ticket / Mandate / Assignment）—— 零 zod 依赖，并根治 U1–U4：
 *
 * - U1: schemaVersion 1|2，支持运行时双向 `dependsOn` / `dependents` 边，写入时迭代式 DFS 拒环。
 * - U2: 原子 `claimTicket()`（task_not_found / already_ended / blocked / already_claimed / agent_busy）。
 * - U3: `tickets/.lock` 列表级锁 + `tickets/.revision` 单调计数 + 可选 `expectedRevision` 409。
 *       全局锁序固定：**列表锁 → 票锁**（绝不在票锁内再拿列表锁）。
 * - U4: `tickets/.lifecycle.json` 记录 deleted 终局；删除后迟到写入抛 410，绝不 mkdir 幽灵复活。
 */
import { hasRuntimeRunningAssignment, isRuntimeDependencySettled } from "../team-contract/runtime-dependency-settlement";
import { matchesAssignmentCustody, validAssignmentCustody, type AssignmentCustody } from "./assignmentCustody";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile, open, lstat } from "node:fs/promises";
import { join } from "node:path";
import { constants } from "node:fs";
import * as lockfile from "proper-lockfile";
import { getTeamDir, getTeamFilePath } from "./teamHelpers";

export class TeamTicketError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Types & Zero-dependency Validators
// ---------------------------------------------------------------------------

export interface Mandate {
  id: string;
  issuedBy: string;
  statement: string;
  createdAt: number;
  revokedBy?: string;
}

export interface Assignment {
  id: string;
  assignee: string;
  status: "pending" | "running" | "ended";
  createdAt: number;
  updatedAt: number;
  result?: string;
  outcome?: "completed" | "failed" | "cancelled";
  custody?: AssignmentCustody;
}

export interface TicketThreadPost {
  id: string;
  from: string;
  text: string;
  at: number;
}

export interface Ticket {
  schemaVersion: 1 | 2;
  id: string;
  teamName: string;
  subject: string;
  description?: string;
  status: "open" | "ended";
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  dependsOn: string[];
  dependents: string[];
  mandates: Mandate[];
  assignments: Assignment[];
  subscribers: string[];
  thread: TicketThreadPost[];
}

export interface Receipt {
  messageId: string;
  reader: string;
  ackedAt: number;
}

export interface TicketListLifecycle {
  generation: number;
  deleted: boolean;
  deletedAt?: number;
}

export type ClaimRejectReason =
  | "task_not_found"
  | "already_ended"
  | "blocked"
  | "already_claimed"
  | "agent_busy"
  | "ownership_unconfirmed";

export type ClaimTicketResult =
  | { ok: true; ticket: Ticket; assignment: Assignment; revision: number; alreadyMine: boolean }
  | { ok: false; reason: ClaimRejectReason; blockingIds?: string[]; revision: number };

const VALID_ASSIGNMENT_STATUSES = new Set(["pending", "running", "ended"]);
const VALID_OUTCOMES = new Set(["completed", "failed", "cancelled"]);
type TicketWriteGuard = () => Promise<void>;

const LOCK_RETRIES = { retries: 10, minTimeout: 5, maxTimeout: 100 } as const;
// Avoid a same-process ticket burst spending its entire bounded file-lock
// retry budget contending with itself. The real file lock still provides
// cross-process exclusion. Each queued action runs its original guards and
// revision CAS at admission, without retrying an attempted operation.
const listLockQueues=new Map<string,Promise<void>>();

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyStr(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function parseTicket(raw: unknown): Ticket {
  if (!isObj(raw)) throw new Error("ticket: expected object");
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
    throw new Error(`ticket.schemaVersion: unsupported (${String(raw.schemaVersion)})`);
  }
  if (!isNonEmptyStr(raw.id)) throw new Error("ticket.id: expected non-empty string");
  if (!isNonEmptyStr(raw.teamName)) throw new Error("ticket.teamName: expected non-empty string");
  if (!isNonEmptyStr(raw.subject)) throw new Error("ticket.subject: expected non-empty string");
  if (raw.status !== "open" && raw.status !== "ended") throw new Error("ticket.status: invalid");
  if (!isNonEmptyStr(raw.createdBy)) throw new Error("ticket.createdBy: expected non-empty string");
  if (!isFiniteNum(raw.createdAt) || !isFiniteNum(raw.updatedAt)) {
    throw new Error("ticket timestamps: expected number");
  }
  if (!Array.isArray(raw.mandates)) throw new Error("ticket.mandates: expected array");
  for (const m of raw.mandates) {
    if (!isObj(m) || !isNonEmptyStr(m.id) || !isNonEmptyStr(m.issuedBy) || !isNonEmptyStr(m.statement) || !isFiniteNum(m.createdAt)) {
      throw new Error("ticket.mandates: invalid item");
    }
  }
  if (!Array.isArray(raw.assignments)) throw new Error("ticket.assignments: expected array");
  for (const a of raw.assignments) {
    if (
      !isObj(a)
      || !isNonEmptyStr(a.id)
      || !isNonEmptyStr(a.assignee)
      || !VALID_ASSIGNMENT_STATUSES.has(String(a.status))
      || !isFiniteNum(a.createdAt)
      || !isFiniteNum(a.updatedAt)
      || (a.outcome !== undefined && !VALID_OUTCOMES.has(String(a.outcome)))
    ) {
      throw new Error("ticket.assignments: invalid item");
    }
  }
  if (!isStringArray(raw.subscribers)) throw new Error("ticket.subscribers: expected string[]");
  if (!Array.isArray(raw.thread)) throw new Error("ticket.thread: expected array");
  for (const post of raw.thread) {
    if (!isObj(post) || !isNonEmptyStr(post.id) || !isNonEmptyStr(post.from) || typeof post.text !== "string" || !isFiniteNum(post.at)) {
      throw new Error("ticket.thread: invalid post");
    }
  }
  const dependsOn = isStringArray(raw.dependsOn) ? [...new Set(raw.dependsOn)] : [];
  const dependents = isStringArray(raw.dependents) ? [...new Set(raw.dependents)] : [];
  return {
    schemaVersion: raw.schemaVersion === 2 ? 2 : 1,
    id: raw.id,
    teamName: raw.teamName,
    subject: raw.subject,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    status: raw.status,
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    ...(isFiniteNum(raw.endedAt) ? { endedAt: raw.endedAt } : {}),
    dependsOn,
    dependents,
    mandates: raw.mandates as Mandate[],
    assignments: raw.assignments as Assignment[],
    subscribers: raw.subscribers,
    thread: raw.thread as TicketThreadPost[],
  };
}

export function safeParseTicket(
  raw: unknown,
): { success: true; data: Ticket } | { success: false; error: string } {
  try {
    return { success: true, data: parseTicket(raw) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function parseReceipt(raw: unknown): Receipt {
  if (!isObj(raw)) throw new Error("receipt: expected object");
  if (!isNonEmptyStr(raw.messageId) || !isNonEmptyStr(raw.reader) || !isFiniteNum(raw.ackedAt)) {
    throw new Error("receipt: invalid fields");
  }
  return { messageId: raw.messageId, reader: raw.reader, ackedAt: raw.ackedAt };
}

export function safeParseReceipt(
  raw: unknown,
): { success: true; data: Receipt } | { success: false; error: string } {
  try {
    return { success: true, data: parseReceipt(raw) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ---------------------------------------------------------------------------
// 路径、列表锁、revision 与防幽灵复活生命周期（U3 / U4）
// ---------------------------------------------------------------------------

const ticketsDir = (teamName: string) => join(getTeamDir(teamName), "tickets");
const ticketPath = (teamName: string, ticketId: string) => join(ticketsDir(teamName), `${sanitizeId(ticketId)}.json`);
const listLockTarget = (teamName: string) => join(ticketsDir(teamName), ".list.lock");
const revisionPath = (teamName: string) => join(ticketsDir(teamName), ".revision");
const listLifecyclePath = (teamName: string) => join(ticketsDir(teamName), ".lifecycle.json");

function sanitizeId(value: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "");
  if (!cleaned) throw new TeamTicketError("ID 不能为空", 400);
  return cleaned;
}

async function renameAtomic(temp: string, target: string, guard?: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    if (guard) await guard();
    try {
      await rename(temp, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (
        process.platform !== "win32"
        || attempt >= 10
        || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")
      ) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(25 * 2 ** attempt, 500)));
    }
  }
}

async function writeAtomicFile(target: string, content: string, guard?: () => Promise<void>): Promise<void> {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    if (guard) await guard();
    await writeFile(temp, content, "utf8");
    await renameAtomic(temp, target, guard);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export async function readTicketListLifecycle(teamName: string): Promise<TicketListLifecycle> {
  try {
    const raw = JSON.parse(await readFile(listLifecyclePath(teamName), "utf8")) as Partial<TicketListLifecycle>;
    return {
      generation: typeof raw.generation === "number" && Number.isFinite(raw.generation) ? raw.generation : 1,
      deleted: raw.deleted === true,
      ...(typeof raw.deletedAt === "number" ? { deletedAt: raw.deletedAt } : {}),
    };
  } catch {
    return { generation: 1, deleted: false };
  }
}

export async function readTicketsRevision(teamName: string): Promise<number> {
  try {
    const raw = (await readFile(revisionPath(teamName), "utf8")).trim();
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

/** Only call under withTicketsListLock; desktop dispatch reserves before ticket write. */
export async function bumpTicketsRevision(teamName: string, guard?: () => Promise<void>): Promise<number> {
  const next = (await readTicketsRevision(teamName)) + 1;
  await writeAtomicFile(revisionPath(teamName), `${next}\n`, guard);
  return next;
}

/** A manual tool cannot circumvent the desktop journal's unresolved effect
 * fence by ending an old row and assigning a new one. Existing owner progress
 * remains independent evidence, not a replay. Caller holds list lock. */
async function assertNoUnconfirmedTicketDispatch(teamName:string,ticketId:string):Promise<void>{
  const path=join(ticketsDir(teamName),`${sanitizeId(ticketId)}.dispatch.json`);
  let before;
  try{before=await lstat(path);}catch(error){
    if((error as NodeJS.ErrnoException).code==="ENOENT")return;
    throw new TeamTicketError("工单调度回执不可读，禁止新派活。",409);
  }
  let text:string;
  try{
    if(!before.isFile()||before.nlink!==1||before.size>1024*1024)throw Error();
    const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try{
      const current=await file.stat();
      if(!current.isFile()||current.ino!==before.ino||current.dev!==before.dev||current.size!==before.size||current.mtimeMs!==before.mtimeMs)throw Error();
      const bytes=Buffer.alloc(current.size);
      let offset=0;
      while(offset<bytes.length){
        const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,offset);
        if(!bytesRead)throw Error();
        offset+=bytesRead;
      }
      const after=await lstat(path);
      if(after.ino!==current.ino||after.dev!==current.dev||after.size!==current.size||after.mtimeMs!==current.mtimeMs)throw Error();
      text=bytes.toString("utf8");
    }finally{await file.close();}
  }catch{throw new TeamTicketError("工单调度回执不可读，禁止新派活。",409);}
  try{
    const {parseDispatchSidecar}=await import("../agent-teams-assignments");
    const records=parseDispatchSidecar(JSON.parse(text),ticketId).records;
    if(records.some(record=>record.outcome==="prepared"||record.outcome==="pending-send"))
      throw new TeamTicketError("工单投递结果待核对，禁止重新派活或结束工单。",409);
  }catch(error){
    if(error instanceof TeamTicketError)throw error;
    throw new TeamTicketError("工单调度回执损坏或不可确认，禁止新派活。",409);
  }
}

function assertExpectedRevision(actual: number, expected: number | undefined): void {
  if (expected !== undefined && actual !== expected) {
    throw new TeamTicketError(`工单列表版本冲突（当前 ${actual}，期望 ${expected}），请刷新后重试`, 409);
  }
}

/**
 * U4: 写入前确认团队未删除（config.json 存在 且 tickets/.lifecycle.json 未标记 deleted）。
 * 防止团队删除后迟到写入 `mkdir -p` 复活幽灵团队/幽灵工单。
 */
async function assertTicketListWritable(teamName: string): Promise<void> {
  const lifecycle = await readTicketListLifecycle(teamName);
  if (lifecycle.deleted) {
    throw new TeamTicketError(`团队 "${teamName}" 的工单列表已关闭（deleted），拒绝写入`, 410);
  }
  try {
    await readFile(getTeamFilePath(teamName), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new TeamTicketError(`团队 "${teamName}" 不存在或已删除，拒绝写入工单`, 410);
    }
    throw error;
  }
}

/**
 * U3: 列表级锁 `tickets/.lock`。锁序铁律：列表锁 → 票锁。
 */
export async function withTicketsListLock<T>(
  teamName: string,
  run: () => Promise<T>,
  options: { allowMissingTeam?: boolean; guard?: TicketWriteGuard; createIfMissing?: boolean } = {},
): Promise<T> {
  const dir=ticketsDir(teamName);
  const previous=listLockQueues.get(dir)??Promise.resolve();
  const action=previous.then(async()=>{
    if(ticketsDir(teamName)!==dir)throw new TeamTicketError("工单目录已变化，未执行操作",409);
    return withTicketsFileLock(teamName,dir,run,options);
  });
  const tail=action.then(()=>{},()=>{});
  listLockQueues.set(dir,tail);
  try{return await action;}finally{if(listLockQueues.get(dir)===tail)listLockQueues.delete(dir);}
}

async function withTicketsFileLock<T>(
  teamName:string,dir:string,run:()=>Promise<T>,
  options:{allowMissingTeam?:boolean;guard?:TicketWriteGuard;createIfMissing?:boolean},
):Promise<T>{
  if (options.guard) await options.guard();
  if (!options.allowMissingTeam) {
    await assertTicketListWritable(teamName);
  }
  if (!options.guard) await mkdir(dir, { recursive: true });
  else if (options.createIfMissing) {
    // A guarded creation may create the tickets directory, never the parent
    // team. Re-check on either side of the non-recursive mkdir.
    await options.guard();
    await mkdir(dir).catch(error => { if (error.code !== "EEXIST") throw error; });
    await options.guard();
  }
  const target = listLockTarget(teamName);
  if (options.guard) await options.guard();
  await writeFile(target, "{}", { encoding: "utf-8", flag: "wx" }).catch(() => {});
  const release = await lockfile.lock(target, {
    lockfilePath: join(dir, ".lock"),
    realpath: false,
    retries: { ...LOCK_RETRIES },
  });
  try {
    if (options.guard) await options.guard();
    if (!options.allowMissingTeam) {
      await assertTicketListWritable(teamName);
    }
    return await run();
  } finally {
    await release().catch(() => {});
  }
}

/** U4: 删除团队前标记工单列表已关闭（阻止迟到写入复活目录）。 */
export async function markTicketListDeleted(teamName: string, assertCurrent?: () => Promise<void>): Promise<void> {
  try {
    await withTicketsListLock(
      teamName,
      async () => {
        await assertCurrent?.();
        const current = await readTicketListLifecycle(teamName);
        const next: TicketListLifecycle = {
          generation: current.generation + 1,
          deleted: true,
          deletedAt: Date.now(),
        };
        await assertCurrent?.();
        await writeAtomicFile(listLifecyclePath(teamName), JSON.stringify(next, null, 2));
      },
      { allowMissingTeam: true },
    );
  } catch (error) {
    if (assertCurrent) throw error;
    // 团队目录已不存在时无需标记
  }
}

async function writeTicketUnlocked(ticket: Ticket, guard?: TicketWriteGuard): Promise<void> {
  const dir = ticketsDir(ticket.teamName);
  if (!guard) await mkdir(dir, { recursive: true });
  const target = ticketPath(ticket.teamName, ticket.id);
  await writeAtomicFile(target, JSON.stringify(parseTicket(ticket), null, 2), guard);
}

/** Scoped mutations reserve the revision before writing tickets. If a
 * scope changes between files, a reserved-but-unused revision is safer than
 * a committed edit hidden beneath an old revision. This is not a multi-file
 * crash transaction; a partial/uncertain write must be reconciled. */
async function commitTicketWrites(teamName: string, records: readonly Ticket[], guard?: TicketWriteGuard): Promise<number> {
  if (guard && records.some(record => record.teamName !== teamName)) throw new TeamTicketError("工单归属不匹配", 409);
  const reserved = guard ? await bumpTicketsRevision(teamName, guard) : undefined;
  try {
    for (const record of records) await writeTicketUnlocked(record, guard);
    await guard?.();
  } catch (error) {
    if (!guard) throw error;
    throw new TeamTicketError("工单写入结果待核对，请勿自动重试。", 409);
  }
  return reserved ?? await bumpTicketsRevision(teamName);
}

async function withTicketLockUnlocked<T>(
  teamName: string,
  ticketId: string,
  run: () => Promise<T>,
  guard?: TicketWriteGuard,
): Promise<T> {
  const path = ticketPath(teamName, ticketId);
  if (guard) await guard();
  else {
    await mkdir(ticketsDir(teamName), { recursive: true });
    await writeFile(path, "{}", { encoding: "utf-8", flag: "wx" }).catch(() => {});
  }
  const release = await lockfile.lock(path, {
    lockfilePath: `${path}.lock`,
    realpath: false,
    retries: { ...LOCK_RETRIES },
  });
  try {
    await guard?.();
    return await run();
  } finally {
    await release().catch(() => {});
  }
}

export async function readTicket(teamName: string, ticketId: string): Promise<Ticket | null> {
  try {
    const raw = await readFile(ticketPath(teamName, ticketId), "utf8");
    const parsed = safeParseTicket(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function listTickets(teamName: string): Promise<Ticket[]> {
  let names: string[];
  try {
    names = await readdir(ticketsDir(teamName));
  } catch {
    return [];
  }
  const tickets: Ticket[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".") || name.endsWith(".dispatch.json")) continue;
    const ticket = await readTicket(teamName, name.slice(0, -5));
    if (ticket) tickets.push(ticket);
  }
  return tickets.sort((a, b) => a.createdAt - b.createdAt);
}

// ---------------------------------------------------------------------------
// 迭代式 DFS 环检测（U1）
// ---------------------------------------------------------------------------

function hasCycleIterative(graph: Map<string, readonly string[]>): boolean {
  const color = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  for (const start of graph.keys()) {
    if (color.get(start)) continue;
    const stack: Array<{ node: string; index: number }> = [{ node: start, index: 0 }];
    color.set(start, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const deps = graph.get(frame.node) ?? [];
      if (frame.index >= deps.length) {
        color.set(frame.node, 2);
        stack.pop();
        continue;
      }
      const next = deps[frame.index]!;
      frame.index += 1;
      const state = color.get(next) ?? 0;
      if (state === 1) return true;
      if (state === 0 && graph.has(next)) {
        color.set(next, 1);
        stack.push({ node: next, index: 0 });
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 操作
// ---------------------------------------------------------------------------

export async function createTicket(params: {
  teamName: string;
  subject: string;
  description?: string;
  createdBy: string;
  mandateStatement?: string;
  assignees?: Array<{ assignee: string; custody?: AssignmentCustody }>;
  dependsOn?: string[];
  expectedRevision?: number;
  guard?: TicketWriteGuard;
}): Promise<Ticket> {
  return withTicketsListLock(params.teamName, async () => {
    const rev = await readTicketsRevision(params.teamName);
    assertExpectedRevision(rev, params.expectedRevision);
    const deps = [...new Set((params.dependsOn ?? []).map((id) => id.trim()).filter(Boolean))];
    const existingAll = deps.length > 0 ? await listTickets(params.teamName) : [];
    const byId = new Map(existingAll.map((item) => [item.id, item]));
    for (const depId of deps) {
      if (!byId.has(depId)) {
        throw new TeamTicketError(`依赖工单 ${depId} 不存在`, 400);
      }
    }
    const now = Date.now();
    const ticket: Ticket = {
      schemaVersion: 2,
      id: `ticket-${randomUUID()}`,
      teamName: params.teamName,
      subject: params.subject,
      ...(params.description ? { description: params.description } : {}),
      status: "open",
      createdBy: params.createdBy,
      createdAt: now,
      updatedAt: now,
      dependsOn: deps,
      dependents: [],
      mandates: params.mandateStatement
        ? [{ id: `mandate-${randomUUID()}`, issuedBy: params.createdBy, statement: params.mandateStatement, createdAt: now }]
        : [],
      assignments: (params.assignees ?? []).map((entry) => ({
        id: `assign-${randomUUID()}`,
        assignee: entry.assignee,
        ...(entry.custody ? { custody: entry.custody } : {}),
        status: "pending" as const,
        createdAt: now,
        updatedAt: now,
      })),
      subscribers: [],
      thread: [],
    };
    const writes = [ticket];
    // 双向边同步
    for (const depId of deps) {
      const dep = byId.get(depId)!;
      if (!dep.dependents.includes(ticket.id)) {
        writes.push({
          ...dep,
          schemaVersion: 2,
          dependents: [...dep.dependents, ticket.id],
          updatedAt: now,
        });
      }
    }
    await commitTicketWrites(params.teamName, writes, params.guard);
    return ticket;
  }, { guard: params.guard, createIfMissing: true });
}

/** U1: 添加运行时依赖（ticketId depends on dependsOnId），双向落盘并拒环。 */
export async function addDependency(
  teamName: string,
  ticketId: string,
  dependsOnId: string,
  options: { expectedRevision?: number; guard?: TicketWriteGuard } = {},
): Promise<{ ticket: Ticket; dependency: Ticket; revision: number }> {
  if (ticketId === dependsOnId) {
    throw new TeamTicketError("工单不能依赖自己", 400);
  }
  return withTicketsListLock(teamName, async () => {
    const rev = await readTicketsRevision(teamName);
    assertExpectedRevision(rev, options.expectedRevision);
    const all = await listTickets(teamName);
    const byId = new Map(all.map((item) => [item.id, item]));
    const ticket = byId.get(ticketId);
    if (!ticket) throw new TeamTicketError(`工单 ${ticketId} 不存在`, 404);
    if (options.guard && (ticket.teamName !== teamName || ticket.id !== ticketId)) throw new TeamTicketError("工单归属不匹配", 409);
    const dep = byId.get(dependsOnId);
    if (!dep) throw new TeamTicketError(`依赖工单 ${dependsOnId} 不存在`, 404);

    if (ticket.dependsOn.includes(dependsOnId) && dep.dependents.includes(ticketId)) {
      return { ticket, dependency: dep, revision: rev };
    }

    const graph = new Map<string, readonly string[]>();
    for (const item of all) {
      graph.set(item.id, item.id === ticketId ? [...new Set([...item.dependsOn, dependsOnId])] : item.dependsOn);
    }
    if (hasCycleIterative(graph)) {
      throw new TeamTicketError(`添加依赖 ${ticketId} → ${dependsOnId} 会产生环`, 400);
    }

    const now = Date.now();
    const nextTicket: Ticket = {
      ...ticket,
      schemaVersion: 2,
      dependsOn: [...new Set([...ticket.dependsOn, dependsOnId])],
      updatedAt: now,
    };
    const nextDep: Ticket = {
      ...dep,
      schemaVersion: 2,
      dependents: [...new Set([...dep.dependents, ticketId])],
      updatedAt: now,
    };
    const nextRev = await commitTicketWrites(teamName, [nextTicket, nextDep], options.guard);
    return { ticket: nextTicket, dependency: nextDep, revision: nextRev };
  }, { guard: options.guard });
}

/** U1: 移除运行时依赖，双向原子更新。 */
export async function removeDependency(
  teamName: string,
  ticketId: string,
  dependsOnId: string,
  options: { expectedRevision?: number; guard?: TicketWriteGuard } = {},
): Promise<{ ticket: Ticket; revision: number }> {
  return withTicketsListLock(teamName, async () => {
    const rev = await readTicketsRevision(teamName);
    assertExpectedRevision(rev, options.expectedRevision);
    const ticket = await readTicket(teamName, ticketId);
    if (!ticket) throw new TeamTicketError(`工单 ${ticketId} 不存在`, 404);
    if (options.guard && (ticket.teamName !== teamName || ticket.id !== ticketId)) throw new TeamTicketError("工单归属不匹配", 409);
    const dep = await readTicket(teamName, dependsOnId);
    const now = Date.now();
    const nextTicket: Ticket = {
      ...ticket,
      schemaVersion: 2,
      dependsOn: ticket.dependsOn.filter((id) => id !== dependsOnId),
      updatedAt: now,
    };
    const writes = [nextTicket];
    if (dep && dep.dependents.includes(ticketId)) {
      writes.push({
        ...dep,
        schemaVersion: 2,
        dependents: dep.dependents.filter((id) => id !== ticketId),
        updatedAt: now,
      });
    }
    const nextRev = await commitTicketWrites(teamName, writes, options.guard);
    return { ticket: nextTicket, revision: nextRev };
  }, { guard: options.guard });
}

/** U2: 原子领取工单（列表锁内完成依赖检查 + 冲突检查 + 忙检查 + 写入）。 */
export async function claimTicket(
  teamName: string,
  ticketId: string,
  assignee: string,
  options: { markInProgress?: boolean; allowBusy?: boolean; expectedRevision?: number; guard?: TicketWriteGuard; custody?: AssignmentCustody; requireCustody?: boolean } = {},
): Promise<ClaimTicketResult> {
  return withTicketsListLock(teamName, async () => {
    const rev = await readTicketsRevision(teamName);
    assertExpectedRevision(rev, options.expectedRevision);
    const all = await listTickets(teamName);
    const byId = new Map(all.map((item) => [item.id, item]));
    const ticket = byId.get(ticketId);
    if (!ticket) return { ok: false, reason: "task_not_found", revision: rev };
    if (options.guard && ticket.teamName !== teamName) throw new TeamTicketError("工单归属不匹配", 409);
    if (ticket.status === "ended") return { ok: false, reason: "already_ended", revision: rev };

    // 幂等：自己已经持有活跃 assignment。
    const ownActive = ticket.assignments.find(
      (a) => a.assignee === assignee && (a.status === "pending" || a.status === "running"),
    );
    if (ownActive) {
      if (options.requireCustody && !matchesAssignmentCustody(ownActive.custody, options.custody)) {
        return { ok: false, reason: "ownership_unconfirmed", revision: rev };
      }
      return { ok: true, ticket, assignment: ownActive, revision: rev, alreadyMine: true };
    }

    // 依赖未全部 ended → blocked。
    const blockingIds = ticket.dependsOn.filter((depId) => {
      const dependency=byId.get(depId);
      return dependency?.teamName!==teamName||!isRuntimeDependencySettled(dependency);
    });
    if (blockingIds.length > 0) {
      return { ok: false, reason: "blocked", blockingIds, revision: rev };
    }

    // 他人持有活跃 assignment → already_claimed。
    const otherActive = ticket.assignments.find(
      (a) => a.assignee !== assignee && (a.status === "pending" || a.status === "running"),
    );
    if (otherActive) {
      return { ok: false, reason: "already_claimed", revision: rev };
    }

    // 历史工单状态不能替未结算的 running 派活释放占用。
    if (!options.allowBusy) {
      const busy = all.some(
        (other) =>
          other.id !== ticketId
          && hasRuntimeRunningAssignment(other,assignee),
      );
      if (busy) return { ok: false, reason: "agent_busy", revision: rev };
    }

    if(options.guard)await assertNoUnconfirmedTicketDispatch(teamName,ticket.id);
    if (options.requireCustody && !validAssignmentCustody(options.custody)) return { ok:false,reason:"ownership_unconfirmed",revision:rev };
    const now = Date.now();
    const assignment: Assignment = {
      id: `assign-${randomUUID()}`,
      assignee,
      ...(options.custody ? { custody: options.custody } : {}),
      status: options.markInProgress === false ? "pending" : "running",
      createdAt: now,
      updatedAt: now,
    };
    const next: Ticket = {
      ...ticket,
      schemaVersion: 2,
      updatedAt: now,
      assignments: [...ticket.assignments, assignment],
    };
    const nextRev = await commitTicketWrites(teamName, [next], options.guard);
    return { ok: true, ticket: next, assignment, revision: nextRev, alreadyMine: false };
  }, { guard: options.guard });
}

export async function addMandate(
  teamName: string,
  ticketId: string,
  params: { statement: string; issuedBy: string; revokes?: string; expectedRevision?: number; guard?: TicketWriteGuard },
): Promise<{ ticket: Ticket; mandate: Mandate }> {
  return withTicketsListLock(teamName, async () => {
    const rev = await readTicketsRevision(teamName);
    assertExpectedRevision(rev, params.expectedRevision);
    return withTicketLockUnlocked(teamName, ticketId, async () => {
      const ticket = await readTicket(teamName, ticketId);
      if (!ticket) throw new TeamTicketError(`工单 ${ticketId} 不存在`, 404);
      if (params.guard && (ticket.teamName !== teamName || ticket.id !== ticketId)) throw new TeamTicketError("工单归属不匹配", 409);
      const now = Date.now();
      if (params.revokes) {
        const old = ticket.mandates.find((mandate) => mandate.id === params.revokes);
        if (!old) throw new TeamTicketError(`Mandate ${params.revokes} 不存在`, 404);
        if (old.revokedBy) throw new TeamTicketError(`Mandate ${params.revokes} 已被 ${old.revokedBy} 撤销`, 409);
      }
      const mandate: Mandate = {
        id: `mandate-${randomUUID()}`,
        issuedBy: params.issuedBy,
        statement: params.statement,
        createdAt: now,
      };
      const next: Ticket = {
        ...ticket,
        updatedAt: now,
        mandates: [
          ...ticket.mandates.map((existing) =>
            params.revokes && existing.id === params.revokes ? { ...existing, revokedBy: mandate.id } : existing,
          ),
          mandate,
        ],
      };
      await commitTicketWrites(teamName, [next], params.guard);
      return { ticket: next, mandate };
    }, params.guard);
  }, { guard: params.guard });
}

export async function updateMandate(): Promise<never> {
  throw new TeamTicketError("Mandate 不可变：如需变更，请新建 Mandate 并用 revokes 显式撤销旧的。", 409);
}

export async function addAssignment(
  teamName: string,
  ticketId: string,
  params: { assignee: string; expectedRevision?: number; guard?: TicketWriteGuard; custody?: AssignmentCustody },
): Promise<{ ticket: Ticket; assignment: Assignment }> {
  return withTicketsListLock(teamName, async () => {
    const rev = await readTicketsRevision(teamName);
    assertExpectedRevision(rev, params.expectedRevision);
    return withTicketLockUnlocked(teamName, ticketId, async () => {
      const ticket = await readTicket(teamName, ticketId);
      if (!ticket) throw new TeamTicketError(`工单 ${ticketId} 不存在`, 404);
      if (params.guard && (ticket.teamName !== teamName || ticket.id !== ticketId)) throw new TeamTicketError("工单归属不匹配", 409);
      if(params.guard)await assertNoUnconfirmedTicketDispatch(teamName,ticketId);
      if (ticket.status === "ended") throw new TeamTicketError("工单已结束，不能再派活", 409);
      const now = Date.now();
      const assignment: Assignment = {
        id: `assign-${randomUUID()}`,
        assignee: params.assignee,
        ...(params.custody ? { custody: params.custody } : {}),
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };
      const next: Ticket = { ...ticket, updatedAt: now, assignments: [...ticket.assignments, assignment] };
      await commitTicketWrites(teamName, [next], params.guard);
      return { ticket: next, assignment };
    }, params.guard);
  }, { guard: params.guard });
}

export async function setAssignmentStatus(
  teamName: string,
  ticketId: string,
  assignmentId: string,
  params: { status: Assignment["status"]; result?: string; outcome?: Assignment["outcome"]; expectedRevision?: number; guard?: TicketWriteGuard; expectedAssignee?: string; actorCustody?: AssignmentCustody },
): Promise<{ ticket: Ticket; assignment: Assignment }> {
  return withTicketsListLock(teamName, async () => {
    const rev = await readTicketsRevision(teamName);
    assertExpectedRevision(rev, params.expectedRevision);
    return withTicketLockUnlocked(teamName, ticketId, async () => {
      const ticket = await readTicket(teamName, ticketId);
      if (!ticket) throw new TeamTicketError(`工单 ${ticketId} 不存在`, 404);
      if (params.guard && (ticket.teamName !== teamName || ticket.id !== ticketId)) throw new TeamTicketError("工单归属不匹配", 409);
      const current = ticket.assignments.find((assignment) => assignment.id === assignmentId);
      if (!current) throw new TeamTicketError(`Assignment ${assignmentId} 不存在`, 404);
      if (params.expectedAssignee !== undefined && current.assignee !== params.expectedAssignee) {
        throw new TeamTicketError("仅派活所属成员或当前负责人可更新进度", 403);
      }
      if (params.expectedAssignee !== undefined && !matchesAssignmentCustody(current.custody, params.actorCustody)) {
        throw new TeamTicketError("原派活所属会话或执行未确认，请由负责人明确重新分配后再执行。", 409);
      }
      if (ticket.status === "ended") throw new TeamTicketError("工单已结束，不能再变更派活状态；旧记录请人工核对。", 409);
      if (current.status === "ended") throw new TeamTicketError(`Assignment ${assignmentId} 已结束`, 409);
      if (params.status !== "ended" && params.outcome !== undefined)
        throw new TeamTicketError("仅结束派活时可记录最终结果", 400);
      // Ownership may be assigned in advance, but a pending assignment
      // cannot start OR claim successful completion while prerequisites are
      // unresolved. Fast direct completion is valid once dependencies close.
      // Preserve already-running progress and explicit failed/cancelled
      // settlement rather than strand work when a prerequisite changes.
      const pendingStartOrSuccess=current.status==="pending"&&
        (params.status==="running"||(params.status==="ended"&&params.outcome==="completed"));
      if (pendingStartOrSuccess) {
        for (const id of ticket.dependsOn) {
          const dependency = await readTicket(teamName,id);
          if (!dependency || dependency.id !== id || dependency.teamName !== teamName || !isRuntimeDependencySettled(dependency))
            throw new TeamTicketError("工单仍有未完成或不可确认的依赖，不能开始或标记成功完成派活。",409);
        }
      }
      // A lead's administrative status change must not turn an unresolved
      // effect into an apparent cancellation/settlement. The exact assigned
      // worker may still record its own independently observed progress.
      if(params.guard&&params.expectedAssignee===undefined)await assertNoUnconfirmedTicketDispatch(teamName,ticketId);
      const now = Date.now();
      const updated: Assignment = {
        ...current,
        status: params.status,
        updatedAt: now,
        ...(params.result !== undefined ? { result: params.result } : {}),
        ...(params.outcome !== undefined ? { outcome: params.outcome } : {}),
      };
      const next: Ticket = {
        ...ticket,
        updatedAt: now,
        assignments: ticket.assignments.map((assignment) => (assignment.id === assignmentId ? updated : assignment)),
      };
      await commitTicketWrites(teamName, [next], params.guard);
      return { ticket: next, assignment: updated };
    }, params.guard);
  }, { guard: params.guard });
}

export async function endTicket(
  teamName: string,
  ticketId: string,
  options: { expectedRevision?: number; guard?: TicketWriteGuard } = {},
): Promise<Ticket> {
  return withTicketsListLock(teamName, async () => {
    const rev = await readTicketsRevision(teamName);
    assertExpectedRevision(rev, options.expectedRevision);
    return withTicketLockUnlocked(teamName, ticketId, async () => {
      const ticket = await readTicket(teamName, ticketId);
      if (!ticket) throw new TeamTicketError(`工单 ${ticketId} 不存在`, 404);
    if (options.guard && (ticket.teamName !== teamName || ticket.id !== ticketId)) throw new TeamTicketError("工单归属不匹配", 409);
      if (ticket.assignments.some(assignment=>assignment.status!=="ended"))
        throw new TeamTicketError("工单仍有未结算的派活，请先明确记录各派活的最终状态；不会替成员自动结束。",409);
      if (ticket.status === "ended") return ticket;
      if(options.guard)await assertNoUnconfirmedTicketDispatch(teamName,ticketId);
      const now = Date.now();
      const next: Ticket = { ...ticket, status: "ended", endedAt: now, updatedAt: now };
      await commitTicketWrites(teamName, [next], options.guard);
      return next;
    }, options.guard);
  }, { guard: options.guard });
}

export async function setSubscribers(
  teamName: string,
  ticketId: string,
  subscribers: string[],
  guard?: TicketWriteGuard,
): Promise<Ticket> {
  return withTicketsListLock(teamName, async () => {
    return withTicketLockUnlocked(teamName, ticketId, async () => {
      const ticket = await readTicket(teamName, ticketId);
      if (!ticket) throw new TeamTicketError(`工单 ${ticketId} 不存在`, 404);
      if (guard && (ticket.teamName !== teamName || ticket.id !== ticketId)) throw new TeamTicketError("工单归属不匹配", 409);
      const unique = [...new Set(subscribers.map((name) => name.trim()).filter(Boolean))];
      const next: Ticket = { ...ticket, subscribers: unique, updatedAt: Date.now() };
      await commitTicketWrites(teamName, [next], guard);
      return next;
    }, guard);
  }, { guard: guard });
}

export async function postToThread(
  teamName: string,
  ticketId: string,
  params: { from: string; text: string; guard?: TicketWriteGuard },
): Promise<{ ticket: Ticket; fanout: string[] }> {
  return withTicketsListLock(teamName, async () => {
    return withTicketLockUnlocked(teamName, ticketId, async () => {
      const ticket = await readTicket(teamName, ticketId);
      if (!ticket) throw new TeamTicketError(`工单 ${ticketId} 不存在`, 404);
      if (params.guard && (ticket.teamName !== teamName || ticket.id !== ticketId)) throw new TeamTicketError("工单归属不匹配", 409);
      const now = Date.now();
      const next: Ticket = {
        ...ticket,
        updatedAt: now,
        thread: [...ticket.thread, { id: `post-${randomUUID()}`, from: params.from, text: params.text, at: now }],
      };
      await commitTicketWrites(teamName, [next], params.guard);
      return { ticket: next, fanout: next.subscribers.filter((name) => name !== params.from) };
    }, params.guard);
  }, { guard: params.guard });
}

// ---------------------------------------------------------------------------
// Read receipt
// ---------------------------------------------------------------------------

const acksDir = (teamName: string) => join(getTeamDir(teamName), "acks");
const acksPath = (teamName: string) => join(acksDir(teamName), "receipts.jsonl");

export async function recordAck(teamName: string, messageId: string, reader: string, guard?: TicketWriteGuard): Promise<Receipt> {
  await guard?.();
  await assertTicketListWritable(teamName);
  const dir = acksDir(teamName);
  if (guard) {
    await guard();
    await mkdir(dir).catch(error => { if (error.code !== "EEXIST") throw error; });
    await guard();
  } else await mkdir(dir, { recursive: true });
  const path = acksPath(teamName);
  const release = await lockfile.lock(path, {
    lockfilePath: `${path}.lock`,
    realpath: false,
    retries: { ...LOCK_RETRIES },
  }).catch(async () => {
    await guard?.();
    await writeFile(path, "", { encoding: "utf-8", flag: "wx" }).catch(() => {});
    return lockfile.lock(path, {
      lockfilePath: `${path}.lock`,
      realpath: false,
      retries: { ...LOCK_RETRIES },
    });
  });
  try {
    await guard?.();
    // The read-only projection intentionally tolerates damaged historical
    // lines; a writer must not use that lossy view to overwrite the ledger.
    // Preserve all original valid bytes (including additional legacy fields)
    // and the first receipt's time/order when a caller repeats an ACK.
    let original = "";
    try {
      original = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await readFile(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new TeamTicketError("已读回执记录不可完整读取，请人工核对；不会覆盖历史记录。",409);
    }
    let duplicate: Receipt | undefined;
    try {
      for (const line of original.split("\n")) {
        if (!line.trim()) continue;
        const entry = parseReceipt(JSON.parse(line));
        if (!duplicate && entry.messageId === messageId && entry.reader === reader) duplicate=entry;
      }
    } catch {
      throw new TeamTicketError("已读回执记录损坏，请人工核对；不会覆盖历史记录。",409);
    }
    await guard?.();
    if (duplicate) return duplicate;
    const receipt: Receipt = { messageId, reader, ackedAt: Date.now() };
    const separator = original && !original.endsWith("\n") ? "\n" : "";
    await writeAtomicFile(path, original + separator + JSON.stringify(receipt) + "\n", guard);
    return receipt;
  } finally {
    await release().catch(() => {});
  }
}

export async function readReceipts(teamName: string): Promise<Receipt[]> {
  try {
    const raw = await readFile(acksPath(teamName), "utf8");
    return raw
      .split("\n")
      .filter((line) => line.trim())
      .flatMap((line) => {
        try {
          const parsed = safeParseReceipt(JSON.parse(line));
          return parsed.success ? [parsed.data] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

export async function listUnacked(
  teamName: string,
  expected: Array<{ messageId: string; readers: string[] }>,
): Promise<Array<{ messageId: string; reader: string }>> {
  const receipts = await readReceipts(teamName);
  const acked = new Set(receipts.map((receipt) => `${receipt.messageId}\u0000${receipt.reader}`));
  const missing: Array<{ messageId: string; reader: string }> = [];
  for (const entry of expected) {
    for (const reader of entry.readers) {
      if (!acked.has(`${entry.messageId}\u0000${reader}`)) missing.push({ messageId: entry.messageId, reader });
    }
  }
  return missing;
}
