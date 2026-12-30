import { NextResponse } from "next/server";
import { withTeamResumePermit } from "@/lib/team-engine/teamExecutionGate";
import { getLifecycle, peekLifecycle, resolveTeamHost } from "@/lib/team-engine";
import { enqueueTeamMutation, teamDirFor, verifyTeamMemberOperationScope } from "@/lib/agent-teams-swimlane-store";
import { readLifecycleSnapshot } from "@/lib/agent-teams-team-actions";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  pauseTeamRuntime,
  assertNoUnresolvedRuntimeMemberEffects,
  readRuntimeControlView,
  readTeamStateForRuntime,
  resumeTeamRuntime,
  RuntimeControlError,
  type RuntimeControlDeps,
} from "@/lib/agent-teams-runtime-control";

export const dynamic = "force-dynamic";

/**
 * GET/POST /api/teams/[team]/runtime-control —— 团队运行时控件（暂停 / 恢复）。
 *
 * [team] 是**目录名**（sanitize 后）。
 * - GET：读运行时控件视图（sidecar 缺失 = running；成员状态从 lifecycle 现读）。
 * - POST body { action: "pause" | "resume", leadSessionId, incarnationId, requestId? }：
 *   - pause：逐成员 release(tombstone:false)（**不含 lead**），回执全 parked ⇒ paused，
 *     任一失败 ⇒ partial；新客户端要求服务端校验后仅停 exact lead 生成。
 *   - resume：逐成员 ensureLive 复活 parked/aborted ⇒ running / partial。
 *   - 共享 per-team mutation 队列（与 stop/reclaim、成员增删同 key 串行）。
 */

const deps: RuntimeControlDeps = {
  readTeamState: (teamDirName) => readTeamStateForRuntime(teamDirName, teamDirFor),
  readLifecycle: (teamDirName) => readLifecycleSnapshot(teamDirName, teamDirFor, { strict: true }),
  resolveLead: (teamDirName) => import("@/lib/agent-teams-swimlane-store").then((m) => m.resolveTeamLeadSession(teamDirName)),
  async release(rawTeamName, memberName, expected) {
    // Never create an empty registry instance in a stop path.
    const lifecycle = peekLifecycle(rawTeamName);
    if (!lifecycle?.release) throw new Error("团队生命周期实例不可用，无法确认暂停");
    return await lifecycle.release(memberName, { tombstone: false, strictStop: true, ...(expected?{expected,stillCurrent:()=>peekLifecycle(rawTeamName)===lifecycle}: {}) });
  },
  async probeRunning(sessionId) {
    const { getRpcSession } = await import("@/lib/rpc-manager");
    return getRpcSession(sessionId)?.isRunning() ?? false;
  },
  async probeAlive(sessionId) {
    const { getRpcSession } = await import("@/lib/rpc-manager");
    return getRpcSession(sessionId)?.isAlive() ?? false;
  },
  async ensureLive(rawTeamName, memberName, scope) {
    if (!scope) return getLifecycle(rawTeamName,resolveTeamHost()).ensureLive(memberName);
    await scope.assertCurrent({sessionId:scope.expectedSessionId,generation:scope.expectedGeneration,status:scope.expectedStatus});
    const lifecycle=getLifecycle(rawTeamName,resolveTeamHost());
    await lifecycle.refreshScopedSnapshot(async()=>{
      await scope.assertCurrent({sessionId:scope.expectedSessionId,generation:scope.expectedGeneration,status:scope.expectedStatus});
      if(peekLifecycle(rawTeamName)!==lifecycle)throw Error("成员生命周期实例已变化，恢复结果待核对");
    });
    return lifecycle.ensureLive(memberName,{scope:{
      ...scope,
      async assertCurrent(entry) {
        await scope.assertCurrent(entry);
        if(peekLifecycle(rawTeamName)!==lifecycle || (await lifecycle.get(memberName))!==entry ||
          peekLifecycle(rawTeamName)!==lifecycle)throw new Error("成员生命周期实例已变化，恢复结果待核对");
      },
    }});
  },
};

function parseIdentity(body: Record<string, unknown>): { leadSessionId: string; incarnationId: string } | null {
  const leadSessionId = typeof body.leadSessionId === "string" ? body.leadSessionId.trim() : "";
  const incarnationId = typeof body.incarnationId === "string" ? body.incarnationId.trim() : "";
  if (!leadSessionId || !incarnationId) return null;
  return { leadSessionId, incarnationId };
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ team: string }> },
) {
  const { team } = await params;
  const headers = { "Cache-Control": "no-store" };
  try {
    const view = await readRuntimeControlView(decodeURIComponent(team), teamDirFor, deps);
    return view ? NextResponse.json(view, { headers })
      : NextResponse.json({ error: "团队不存在" }, { status: 404, headers });
  } catch (error) {
    if (error instanceof RuntimeControlError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers });
    }
    return NextResponse.json({ error: "无法确认团队生命周期记录，请检查后刷新" }, { status: 500, headers });
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ team: string }> },
) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const { team } = await params;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({error:"请求体必须为对象"},{status:400});
  const action = body.action;
  if (action !== "pause" && action !== "resume") {
    return NextResponse.json({ error: "action 必须是 pause 或 resume" }, { status: 400 });
  }
  const identity = parseIdentity(body);
  if (!identity) {
    return NextResponse.json({ error: "leadSessionId 与 incarnationId 必填" }, { status: 400 });
  }

  const teamDirName = decodeURIComponent(team);
  try {
    // 共享 per-team mutation 队列：pause 的 release 与 stop/reclaim、成员增删同 key 串行。
    const scopedPause=action==="pause" && body.abortLead===true;
    if (body.abortLead!==undefined && typeof body.abortLead!=="boolean") return NextResponse.json({error:"abortLead 不合法"},{status:400});
    if (scopedPause && (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision)<1))
      return NextResponse.json({error:"暂停需携带已审阅的运行时版本"},{status:400});
    const scopedResume=action==="resume" && (body.expectedRevision!==undefined || body.requestId!==undefined);
    if(scopedResume && (!Number.isSafeInteger(body.expectedRevision)||Number(body.expectedRevision)<1||
      typeof body.requestId!=="string"||!(/^[A-Za-z0-9_-]{1,128}$/).test(body.requestId))){
      return NextResponse.json({error:"恢复需携带已审阅的运行时版本及请求 ID"},{status:400});
    }
    const view = await enqueueTeamMutation(`team:${teamDirFor(teamDirName)}`, async () => {
      if (action==="resume" && !scopedResume) throw new RuntimeControlError("恢复需要明确的团队版本和请求身份，请刷新工作台。",409);
      if (action==="pause" && !scopedPause) return pauseTeamRuntime(teamDirName,teamDirFor,deps,identity);
      let planId:string;
      try { planId=await verifyTeamMemberOperationScope(teamDirName,identity); }
      catch { throw new RuntimeControlError("无法确认团队或负责人身份，未发出操作",409); }
      const scoped:RuntimeControlDeps={
        ...deps,
        async release(rawTeamName,memberName,expected) {
          if(!scopedPause||!expected)return deps.release(rawTeamName,memberName,expected);
          const lifecycle=peekLifecycle(rawTeamName);
          if(!lifecycle)throw Error("团队生命周期实例不可用，无法确认暂停");
          const assertCurrent=async()=>{
            await verifyTeamMemberOperationScope(teamDirName,identity,planId);
            const state=await deps.readTeamState(teamDirName),recent=await deps.readLifecycle(teamDirName);
            const member=recent[memberName];
            if(!state||state.rawName!==rawTeamName||peekLifecycle(rawTeamName)!==lifecycle||member?.sessionId!==expected.sessionId||
              member?.generation!==expected.generation)throw Error("成员生命周期已变化，暂停结果待核对");
            assertNoUnresolvedRuntimeMemberEffects(state,recent);
          };
          await lifecycle.refreshScopedSnapshot(assertCurrent);
          if(peekLifecycle(rawTeamName)!==lifecycle)throw Error("成员生命周期实例已变化，未发送停止");
          return lifecycle.release(memberName,{tombstone:false,strictStop:true,expected,
            stillCurrent:()=>peekLifecycle(rawTeamName)===lifecycle,assertBeforeStop:assertCurrent});
        },
        async ensureLive(rawTeamName,memberName,scope) {
          if(!scopedResume||!scope)throw new RuntimeControlError("必须在已审阅版本的恢复操作中复活成员",409);
          return withTeamResumePermit({teamName:rawTeamName,...identity,revision:Number(body.expectedRevision),name:memberName,sessionId:scope.expectedSessionId},
            ()=>deps.ensureLive(rawTeamName,memberName,scope));
        },
        assertPauseScope:async()=>{
          try { await verifyTeamMemberOperationScope(teamDirName,identity,planId); }
          catch { throw new RuntimeControlError("团队身份已变化，暂停结果待核对",409); }
        },
        async abortLead(sessionId,verify){
          if(sessionId!==identity.leadSessionId)throw new RuntimeControlError("负责人身份不一致",409);
          const {getRpcSession}=await import("@/lib/rpc-manager");
          await verify();
          const session=getRpcSession(sessionId);
          // No live session means no generation to abort. Never create or wake.
          if(!session)return "already-stopped";
          if(!session.isAlive())return "unknown";
          if(!session.isRunning())return "already-stopped";
          await verify();
          if(getRpcSession(sessionId)!==session||!session.isAlive())return "unknown";
          if(!session.isRunning())return "already-stopped";
          await session.send({type:"abort",preserveQueued:true});
          await verify();
          if(getRpcSession(sessionId)!==session)return "unknown";
          return session.isAlive()&&!session.isRunning()?"stopped":"unknown";
        },
      };
      if(scopedResume)return resumeTeamRuntime(teamDirName,teamDirFor,scoped,identity,String(body.requestId),{expectedRevision:Number(body.expectedRevision)});
      return pauseTeamRuntime(teamDirName,teamDirFor,scoped,identity,{abortLead:true,expectedRevision:Number(body.expectedRevision)});
    });
    return NextResponse.json(view, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof RuntimeControlError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
