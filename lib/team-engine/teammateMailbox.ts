/**
 * Teammate mailbox — live inbox + append-only history, identity-based claim,
 * atomic rename writes, Windows rename retry, proper-lockfile inbox lock.
 */

import { randomUUID } from "node:crypto";
import { open, copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as lockfile from "proper-lockfile";
import { getTeamsDir, TEAM_LEAD_NAME, getMaxUnread } from "./constants";
import { sanitizePathComponent } from "./teamHelpers";

function logDebug(message: string): void {
  if (process.env.PI_TEAM_DEBUG) console.error(`[team-engine:mailbox] ${message}`);
}

function getErrnoCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === "string" ? code : undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const LOCK_OPTIONS = {
  retries: {
    retries: 30,
    minTimeout: 5,
    maxTimeout: 100,
  },
};

const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export type TeammateMessage = {
  id?: string;
  from: string;
  text: string;
  timestamp: string;
  read: boolean;
  color?: string;
  summary?: string;
  /** Durable unresolved host wake admission. Never auto-drain/re-wake it. */
  wakeAttemptId?: string;
};

const wakeHeld=(message:TeammateMessage)=>Object.hasOwn(message,"wakeAttemptId");

export function createMailboxMessageId(): string {
  return `mailbox-${randomUUID()}`;
}

export function createMailboxMessage(message: Omit<TeammateMessage, "read">): TeammateMessage {
  return {
    ...message,
    id: message.id ?? createMailboxMessageId(),
    read: false,
  };
}

export function isTrustedTeamLeaderMessage(message: TeammateMessage): boolean {
  return message.from === TEAM_LEAD_NAME;
}

export function getInboxPath(agentName: string, teamName?: string): string {
  const team = teamName || "default";
  const safeTeam = sanitizePathComponent(team);
  const safeAgentName = sanitizePathComponent(agentName);
  return join(getTeamsDir(), safeTeam, "inboxes", `${safeAgentName}.json`);
}

async function ensureInboxDir(teamName?: string): Promise<void> {
  const team = teamName || "default";
  const inboxDir = join(getTeamsDir(), sanitizePathComponent(team), "inboxes");
  await mkdir(inboxDir, { recursive: true });
}

export const MAILBOX_HISTORY_SUFFIX = ".history.jsonl";

export function getInboxHistoryPath(inboxPath: string): string {
  const stem = inboxPath.endsWith(".json")
    ? inboxPath.slice(0, -".json".length)
    : inboxPath;
  return `${stem}${MAILBOX_HISTORY_SUFFIX}`;
}

export function getMailboxMessageIdentity(
  message: Pick<TeammateMessage, "id" | "from" | "timestamp" | "text">,
): string {
  return message.id
    ? `id:${message.id}`
    : `legacy:${message.from}|${message.timestamp}|${message.text}`;
}

function isMailboxRecord(value: unknown): value is TeammateMessage {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseInboxContent(content: string): TeammateMessage[] | undefined {
  if (content.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  return parsed.filter(isMailboxRecord);
}

async function readInboxFile(inboxPath: string): Promise<TeammateMessage[]> {
  let content: string;
  try {
    content = await readFile(inboxPath, "utf-8");
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") return [];
    logDebug(`Failed to read inbox ${inboxPath}: ${error}`);
    return [];
  }
  const messages = parseInboxContent(content);
  if (!messages) {
    logDebug(`unparseable inbox at ${inboxPath}, treating as empty`);
    return [];
  }
  return messages;
}

async function readInboxHistory(historyPath: string): Promise<TeammateMessage[]> {
  let content: string;
  try {
    content = await readFile(historyPath, "utf-8");
  } catch (error) {
    if (getErrnoCode(error) !== "ENOENT") {
      logDebug(`Failed to read inbox history ${historyPath}: ${error}`);
    }
    return [];
  }
  const messages: TeammateMessage[] = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isMailboxRecord(parsed)) messages.push({ ...parsed, read: true });
    } catch {
      // Torn last line ignored
    }
  }
  return messages;
}

export async function readMailbox(agentName: string, teamName?: string): Promise<TeammateMessage[]> {
  const inboxPath = getInboxPath(agentName, teamName);
  const [live, history] = await Promise.all([
    readInboxFile(inboxPath),
    readInboxHistory(getInboxHistoryPath(inboxPath)),
  ]);
  const seen = new Set<string>();
  const result: TeammateMessage[] = [];
  for (const message of [...live, ...history]) {
    const identity = getMailboxMessageIdentity(message);
    if (seen.has(identity)) continue;
    seen.add(identity);
    result.push(message);
  }
  return result;
}

export async function readUnreadMessages(agentName: string, teamName?: string): Promise<TeammateMessage[]> {
  const messages = await readInboxFile(getInboxPath(agentName, teamName));
  return messages.filter((message) => !message.read);
}

/** Keep unresolved host wake messages visible in readMailbox/readUnreadMessages
 * but never present them to an automatic consumer as deliverable work. */
export async function readDeliverableMessages(agentName:string,teamName?:string):Promise<TeammateMessage[]>{
  return (await readUnreadMessages(agentName,teamName)).filter(message=>!wakeHeld(message));
}

export async function readMailboxHistory(agentName: string, teamName?: string): Promise<TeammateMessage[]> {
  const historyPath = getInboxHistoryPath(getInboxPath(agentName, teamName));
  return readInboxHistory(historyPath);
}

async function readInboxForUpdate(
  inboxPath: string,
  guard?: () => Promise<void>,
): Promise<{ messages: TeammateMessage[]; content?: string }> {
  let content: string;
  try {
    content = await readFile(inboxPath, "utf-8");
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") return { messages: [] };
    throw error;
  }
  const messages = parseInboxContent(content);
  if (messages) return { messages, content };
  if (guard) throw Error("Guarded mailbox is unreadable");
  const preservedPath = `${inboxPath}.corrupt-${Date.now()}`;
  await copyFile(inboxPath, preservedPath);
  logDebug(`unparseable inbox preserved at ${preservedPath} before it is replaced`);
  return { messages: [] };
}

async function appendInboxHistory(historyPath: string, messages: TeammateMessage[], guard?: () => Promise<void>): Promise<void> {
  if (messages.length === 0) return;
  const lines = messages.map((message) => JSON.stringify({ ...message, read: true })).join("\n");
  if (guard) await guard();
  const handle = await open(historyPath, "a+");
  try {
    const { size } = await handle.stat();
    let separator = "";
    if (size > 0) {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      if (last[0] !== 0x0a) separator = "\n";
    }
    if (guard) await guard();
    await handle.write(`${separator}${lines}\n`);
  } finally {
    await handle.close();
  }
}

async function replaceInboxFile(inboxPath: string, content: string, guard?: () => Promise<void>): Promise<void> {
  const temporaryPath = `${inboxPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    if (guard) await guard();
    await writeFile(temporaryPath, content, { encoding: "utf-8", flag: "wx" });
    for (let attempt = 0; ; attempt += 1) {
      if (guard) await guard();
      try {
        await rename(temporaryPath, inboxPath);
        return;
      } catch (error) {
        if (
          process.platform !== "win32"
          || attempt >= 10
          || !RENAME_RETRY_CODES.has(getErrnoCode(error) ?? "")
        ) {
          throw error;
        }
        await sleep(Math.min(25 * 2 ** attempt, 500));
      }
    }
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function updateInbox(
  inboxPath: string,
  update: (messages: TeammateMessage[]) => TeammateMessage[],
  guard?: () => Promise<void>,
): Promise<void> {
  const release = await lockfile.lock(inboxPath, {
    lockfilePath: `${inboxPath}.lock`,
    realpath: false,
    ...LOCK_OPTIONS,
  });
  try {
    if (guard) await guard();
    const current = await readInboxForUpdate(inboxPath, guard);
    const next = update(current.messages);
    await appendInboxHistory(
      getInboxHistoryPath(inboxPath),
      next.filter((message) => message.read), guard,
    );
    const content = JSON.stringify(next.filter((message) => !message.read));
    if (content !== current.content) {
      await replaceInboxFile(inboxPath, content, guard);
    }
  } finally {
    try {
      await release();
    } catch (error) {
      logDebug(`inbox lock release failed: ${error}`);
    }
  }
}

export async function writeToMailbox(
  recipientName: string,
  message: Omit<TeammateMessage, "read">,
  teamName?: string,
  options?: { recordAsRead?: boolean; assertCurrent?: () => Promise<void> },
): Promise<boolean> {
  const inboxPath = getInboxPath(recipientName, teamName);
  try {
    if (options?.assertCurrent) {
      await options.assertCurrent();
      // No recursive recreation of a retired team while a guarded send waits.
      const inboxDir = join(getTeamsDir(), sanitizePathComponent(teamName || "default"), "inboxes");
      try { await mkdir(inboxDir); } catch (error) { if (getErrnoCode(error) !== "EEXIST") throw error; }
      await options.assertCurrent();
    } else await ensureInboxDir(teamName);
    try {
      await writeFile(inboxPath, "[]", { encoding: "utf-8", flag: "wx" });
    } catch (error) {
      if (getErrnoCode(error) !== "EEXIST") throw error;
    }
    const newMessage = createMailboxMessage(message);
    if (options?.recordAsRead) {
      const release = await lockfile.lock(inboxPath, {
        lockfilePath: `${inboxPath}.lock`,
        realpath: false,
        ...LOCK_OPTIONS,
      });
      try {
        await appendInboxHistory(getInboxHistoryPath(inboxPath), [{ ...newMessage, read: true }], options.assertCurrent);
      } finally {
        await release().catch(() => {});
      }
      return true;
    }
    let full = false;
    await updateInbox(inboxPath, (messages) => {
      const limit = getMaxUnread();
      if (limit > 0 && messages.length >= limit) {
        full = true;
        return messages;
      }
      return [...messages, newMessage];
    }, options?.assertCurrent);
    if (full) {
      logDebug(`inbox for ${recipientName} reached its unread limit (${getMaxUnread()}); message not delivered`);
      return false;
    }
    return true;
  } catch (error) {
    logDebug(`Failed to write to inbox for ${recipientName}: ${error}`);
    if (options?.assertCurrent) throw error; // ambiguous guarded IO is not a definite refusal
    return false;
  }
}

export async function claimMailboxMessages(
  agentName: string,
  teamName: string | undefined,
  candidates: readonly TeammateMessage[],
  guard?: () => Promise<void>,
  maxClaims=Number.POSITIVE_INFINITY,
): Promise<TeammateMessage[] | undefined> {
  if (candidates.length === 0||maxClaims<=0) return [];
  const identities = new Set(candidates.map(getMailboxMessageIdentity));
  const inboxPath = getInboxPath(agentName, teamName);
  let claimed: TeammateMessage[] = [];
  try {
    await updateInbox(inboxPath, (messages) => {
      claimed = [];
      const counts=new Map<string,number>();
      for(const message of messages){const identity=getMailboxMessageIdentity(message);counts.set(identity,(counts.get(identity)??0)+1);}
      return messages.map((message) => {
        const identity=getMailboxMessageIdentity(message);
        // Reused/corrupt identities cannot prove a unique claim. Do not
        // mark either duplicate read or hand one arbitrarily to the caller.
        if (claimed.length>=maxClaims||message.read || wakeHeld(message) || !identities.has(identity)||counts.get(identity)!==1) {
          return message;
        }
        claimed.push(message);
        return { ...message, read: true };
      });
    }, guard);
    return claimed;
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") return [];
    logDebug(`could not mark ${candidates.length} message(s) read for ${agentName}: ${error}`);
    return undefined;
  }
}

export interface MailboxWakeReservation {
  attemptId:string;
  messages:TeammateMessage[];
}

/** Persist admission BEFORE invoking the host. Serializing only this short
 * inbox mutation (not the host await) prevents other drain/flush paths from
 * consuming the same messages while a wake is unresolved, even after reload. */
export async function reserveMailboxWake(
  agentName:string,teamName:string,candidates:readonly TeammateMessage[],
  guard:()=>Promise<void>,
):Promise<MailboxWakeReservation>{
  const identities=new Set(candidates.map(getMailboxMessageIdentity));
  const attemptId=randomUUID();
  let reserved:TeammateMessage[]=[];
  if(!identities.size)return {attemptId,messages:reserved};
  await updateInbox(getInboxPath(agentName,teamName),messages=>{
    reserved=[];
    const counts=new Map<string,number>();
    for(const message of messages){
      const id=getMailboxMessageIdentity(message);
      counts.set(id,(counts.get(id)??0)+1);
    }
    return messages.map(message=>{
      const id=getMailboxMessageIdentity(message);
      if(message.read||wakeHeld(message)||!identities.has(id)||counts.get(id)!==1)return message;
      const next={...message,wakeAttemptId:attemptId};
      reserved.push(next);
      return next;
    });
  },guard);
  return {attemptId,messages:reserved};
}

/** A definite false wake may release exactly its own reservation. A true
 * acknowledgement claims exactly the same batch. Throws/unknown effects
 * never call this method; a lost settlement leaves the held evidence intact.
 */
export async function settleMailboxWake(
  agentName:string,teamName:string,reservation:MailboxWakeReservation,accepted:boolean,
  guard:()=>Promise<void>,
):Promise<boolean>{
  const ids=new Set(reservation.messages.map(getMailboxMessageIdentity));
  if(!ids.size||ids.size!==reservation.messages.length)return false;
  let settled=false;
  await updateInbox(getInboxPath(agentName,teamName),messages=>{
    const matching=messages.filter(message=>!message.read&&message.wakeAttemptId===reservation.attemptId&&
      ids.has(getMailboxMessageIdentity(message)));
    if(matching.length!==ids.size||new Set(matching.map(getMailboxMessageIdentity)).size!==ids.size)return messages;
    settled=true;
    const matched=new Set(matching);
    return messages.map(message=>{
      if(!matched.has(message))return message;
      const next={...message,read:accepted};
      delete next.wakeAttemptId;
      return next;
    });
  },guard);
  return settled;
}

export async function markMessagesAsReadByIdentity(
  agentName: string,
  teamName: string | undefined,
  delivered: readonly TeammateMessage[],
): Promise<boolean> {
  return (await claimMailboxMessages(agentName, teamName, delivered)) !== undefined;
}

export async function clearMailbox(agentName: string, teamName?: string): Promise<void> {
  const inboxPath = getInboxPath(agentName, teamName);
  try {
    await updateInbox(inboxPath, (messages) =>
      messages.map((message) => (message.read ? message : { ...message, read: true })),
    );
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") return;
    logDebug(`Failed to clear inbox for ${agentName}: ${error}`);
  }
}

type TeammateMessageEnvelope = {
  from: string;
  text: string;
  color?: string;
  summary?: string;
};

export const TEAMMATE_MESSAGE_TAG = "teammate-message";

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function formatTeammateMessage(message: TeammateMessageEnvelope): string {
  const colorAttr = message.color ? ` color="${escapeXmlAttr(message.color)}"` : "";
  const summaryAttr = message.summary ? ` summary="${escapeXmlAttr(message.summary)}"` : "";
  return `<${TEAMMATE_MESSAGE_TAG} teammate_id="${escapeXmlAttr(message.from)}"${colorAttr}${summaryAttr}>\n${message.text}\n</${TEAMMATE_MESSAGE_TAG}>`;
}

export function formatTeammateMessages(messages: readonly TeammateMessageEnvelope[]): string {
  return messages.map(formatTeammateMessage).join("\n\n");
}
