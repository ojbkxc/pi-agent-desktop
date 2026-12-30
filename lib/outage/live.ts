/**
 * 生产依赖组装（server-only）：把 scheduler 的注入点接到真实世界。
 *
 * 唯一调用者是 `instrumentation-node.ts`：
 *
 * ```ts
 * void import("./lib/outage/live").then(({ startLiveOutageScheduler }) => startLiveOutageScheduler());
 * ```
 *
 * 懒加载原则与 autofix 一致：`rpc-manager` / `pi-ai` / `pi-coding-agent` 都靠
 * `await import()` 才进内存，instrumentation 的启动路径保持轻。
 */
import { defaultAgentDir } from "../agent-dir";
import { readLastUserMessageEntryId, scanSessionTail } from "./session-probe";
import {
  startOutageSchedulerLoop,
  type OutageSchedulerDeps,
  type OutageSessionLike,
  type OutageAttemptGuard,
} from "./scheduler";
import type { OutageRecord } from "./types";
import { resolveScheduledSessionScope,canContinueScheduledSession,withScheduledSessionEffect,ScheduledExecutionBlocked,assertScheduledTeamFence,type ScheduledSessionScope } from "../team-engine/scheduledSessionScope";
function liveRegistry(){
  return (globalThis as unknown as {__piSessions?:Map<string,OutageSessionLike>}).__piSessions;
}
function scopedSession(sessionId:string,session:OutageSessionLike,scopePromise:Promise<ScheduledSessionScope>,guard?:OutageAttemptGuard):OutageSessionLike{
  const current=()=>liveRegistry()?.get(sessionId)===session;
  return {
    isAlive:()=>current()&&(session.isAlive?.()??true),
    isRunning:()=>current()&&(session.isRunning?.()??false),
    async send(command){
      // Never reclassify an old operation using a replacement team's identity.
      const scope=await scopePromise;
      await guard?.verify();
      return withScheduledSessionEffect(sessionId,scope,()=>{
        const assert=()=>{
          guard?.assertCurrent();assertScheduledTeamFence(scope);
          const file=(session as OutageSessionLike&{sessionFile?:string}).sessionFile;
          if(file&&guard)guard.assertLastUser(scanSessionTail(file).lastUserMessageId);
          if(!current()||!session.isAlive?.())throw new ScheduledExecutionBlocked();
        };
        assert();
        if(session.isRunning?.()||!session.sendScheduledPrompt)throw new ScheduledExecutionBlocked();
        return session.sendScheduledPrompt(command,{assertCurrent:assert,async verify(){
          assert();await guard?.verify();
          if(!await canContinueScheduledSession(sessionId,scope))throw new ScheduledExecutionBlocked();
          assert();
        }});
      });
    },
  };
}

/** 记录里保存的会话文件路径优先；没有就按 id 解析。 */
async function resolveRecordSessionFile(
  record: OutageRecord,
  module: { resolveSessionPath(sessionId: string): Promise<string | null> },
): Promise<string | null> {
  if (record.sessionFile) return record.sessionFile;
  try {
    return await module.resolveSessionPath(record.sessionId);
  } catch {
    return null;
  }
}

export function createLiveOutageDeps(overrides: Partial<OutageSchedulerDeps> = {}): OutageSchedulerDeps {
  return {
    now: () => Date.now(),
    async prepareResume(sessionId){
      const scope=await resolveScheduledSessionScope(sessionId);
      return {scope,allow:()=>canContinueScheduledSession(sessionId,scope)};
    },
    getSession(sessionId,admission,guard) {
      // Lazy so instrumentation can start without loading the session stack.
      const session=liveRegistry()?.get(sessionId);
      if(!session?.isAlive?.())return undefined;
      return scopedSession(sessionId,session,admission?Promise.resolve(admission.scope):resolveScheduledSessionScope(sessionId),guard);
    },
    async openSession(record,admission,guard) {
      const scope=admission?.scope??await resolveScheduledSessionScope(record.sessionId);
      const [{ startRpcSession }, sessionReader] = await Promise.all([
        import("../rpc-manager"),
        import("../session-reader"),
      ]);
      const filePath = await resolveRecordSessionFile(record, sessionReader);
      if (!filePath) {
        throw new Error(`Session file not found for ${record.sessionId}`);
      }
      await guard?.verify();
      const {session}=await withScheduledSessionEffect(record.sessionId,scope,()=>{
        guard?.assertCurrent();
        if(guard)guard.assertLastUser(scanSessionTail(filePath).lastUserMessageId);
        if(liveRegistry()?.get(record.sessionId)?.isAlive?.())throw new ScheduledExecutionBlocked();
        return startRpcSession(record.sessionId,filePath,record.cwd??undefined,{
          allowInitialModelFallback:true,skipToolApproval:true,
        });
      });
      if(liveRegistry()?.get(record.sessionId)!==session)throw new ScheduledExecutionBlocked();
      return scopedSession(record.sessionId,session as unknown as OutageSessionLike,Promise.resolve(scope),guard);
    },
    async probe(record) {
      const { buildOutageProbe } = await import("./probe");
      return buildOutageProbe(record);
    },
    async lastUserMessageId(sessionId) {
      return readLastUserMessageEntryId(sessionId);
    },
    agentDir: defaultAgentDir(),
    ...overrides,
  };
}

/** instrumentation 的唯一入口。 */
export function startLiveOutageScheduler(): void {
  startOutageSchedulerLoop(createLiveOutageDeps());
}