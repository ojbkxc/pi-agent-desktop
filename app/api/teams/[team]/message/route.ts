import {lstat} from "node:fs/promises";
import {join} from "node:path";
import {admitDirectMessage,directMessageAdmissionName} from "@/lib/agent-teams-direct-message-journal";
import {validDirectMessageRequest} from "@/lib/team-contract/direct-message-receipt";
import {createAssignmentScope,parseAssignmentScope} from "@/lib/agent-teams-assignment-scope";
import {withTeamExecutionReservation} from "@/lib/team-engine/teamExecutionReservations";
import {teamExecutionDecision} from "@/lib/team-engine/teamExecutionGate";
import { NextResponse } from "next/server";
import {
  getBus,
  getLifecycle,
  readMergedMemberNames,
  resolveTeamHost,
  writeToMailbox,
} from "@/lib/team-engine";
import { readTeamConfigSnapshot, teamDirFor } from "@/lib/agent-teams-swimlane-store";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

type DirectMessageMode = "followup" | "steer" | "interrupt";

interface DirectMessageBody {
  to?: unknown;
  text?: unknown;
  mode?: unknown;
  summary?: unknown;
  identity?: unknown;
  target?: unknown;
  clientRequestId?: unknown;
}

const VALID_MODES = new Set<DirectMessageMode>(["followup", "steer", "interrupt"]);

function parseMode(value: unknown): DirectMessageMode | null {
  if (value === undefined) return "followup";
  return typeof value === "string" && VALID_MODES.has(value as DirectMessageMode)
    ? (value as DirectMessageMode)
    : null;
}

/**
 * POST /api/teams/[team]/message —— 人类指挥台直接向成员发消息 / 纠偏 / 打断重派。
 *
 * body: { to: string ("*" | "@idle" | memberName), text: string, mode?: "followup" | "steer" | "interrupt", summary?: string }
 * 返回如实反映实际执行模式与投递结果（{ ok, to, modeRequested, modeUsed, outcome, receipts?, error? }）。
 */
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
  const teamDirName = team;
  if(!teamDirName||teamDirName.length>256||teamDirName==="."||teamDirName===".."||/[\/\\\u0000-\u001f\u007f]/u.test(teamDirName))
    return NextResponse.json({error:"Invalid team lookup"},{status:400});

  let body: DirectMessageBody;
  try {
    body = (await req.json()) as DirectMessageBody;
  } catch {
    return NextResponse.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({error:"Invalid message body"},{status:400});
  const to = typeof body.to === "string" ? body.to.trim() : "";
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const mode = parseMode(body.mode);
  const summary = typeof body.summary === "string" && body.summary.trim()
    ? body.summary.trim().slice(0, 160)
    : text.slice(0, 80);

  if (!to) {
    return NextResponse.json({ error: "to 必填（成员名、\"*\" 或 \"@idle\"）" }, { status: 400 });
  }
  if (!text) {
    return NextResponse.json({ error: "text 必填且不能为空" }, { status: 400 });
  }
  if (!mode) {
    return NextResponse.json({ error: "mode 必须是 followup、steer 或 interrupt" }, { status: 400 });
  }

  const scoped=body.identity!==undefined||body.target!==undefined||body.clientRequestId!==undefined;
  const client= scoped?parseAssignmentScope(body.identity,body.target,to):null;
  const requestId=typeof body.clientRequestId==="string"&&/^[A-Za-z0-9_-]{16,128}$/.test(body.clientRequestId)?body.clientRequestId:null;
  if(scoped&&(!client||!requestId||to==="*"||to==="@idle"))return NextResponse.json({error:"Invalid scoped message"},{status:400});
  const echo=client&&requestId?{team:teamDirName,identity:client.identity,target:client.target,clientRequestId:requestId}:null;
  const operation=echo?{...echo,mode}:null;
  if(scoped&&!validDirectMessageRequest(operation))return NextResponse.json({error:"Invalid scoped message"},{status:400});
  const noStore={headers:{"Cache-Control":"no-store"}};
  const uncertain=()=>NextResponse.json({...echo,ok:false,to,modeRequested:mode,outcome:"unknown",code:"message_outcome_unknown"},{status:409,...noStore});
  const rejected=()=>NextResponse.json({...echo,ok:false,to,modeRequested:mode,outcome:"rejected",code:"message_scope_rejected"},{status:409,...noStore});
  const config = await readTeamConfigSnapshot(teamDirName);
  if (!config) {
    return NextResponse.json({ error: "团队不存在" }, { status: 404 });
  }
  const rawTeamName = config.rawName;
  const teamDir = teamDirFor(teamDirName);
  const mergedNames = await readMergedMemberNames(teamDirName);

  const isGroup = to === "*" || to === "@idle";
  if (!isGroup && !mergedNames.includes(to)) {
    return NextResponse.json({ error: `成员 "${to}" 不在团队名册中` }, { status: 404 });
  }
  if (isGroup && mode !== "followup") {
    return NextResponse.json(
      { error: "群发目标（\"*\" / \"@idle\"）仅支持 followup 模式" },
      { status: 400 },
    );
  }

  const host = resolveTeamHost();
  const lifecycle = getLifecycle(rawTeamName, host);
  const bus = getBus(rawTeamName, {
    host: () => resolveTeamHost(),
    lifecycle: () => {
      const current = getLifecycle(rawTeamName, resolveTeamHost());
      return {
        get: (name: string) => current.get(name),
        ensureLive: (name: string) => current.ensureLive(name),
        markIdle: (name: string) => current.markIdle(name),
      };
    },
    teamName: () => rawTeamName,
    self: () => "human",
    members: () => readMergedMemberNames(teamDirName),
  });

  if(client&&requestId&&operation){
    let guard:Awaited<ReturnType<typeof createAssignmentScope>>;
    const makeGuard=()=>createAssignmentScope({teamDirName,teamDir,rawName:rawTeamName,toMember:to,client});
    // One durable admission per exact client operation. Retain even torn or
    // unconfirmed intents: repeat calls never replay the host effect. Marker
    // carries no message, payload hash, provider credentials or host errors.
    const marker=join(teamDir,directMessageAdmissionName(operation));
    try{await lstat(marker);return uncertain();}
    catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")return uncertain();}
    try{guard=await makeGuard();await guard.assertCurrent("effect");}
    catch{return rejected();}
    let admission:Awaited<ReturnType<typeof admitDirectMessage>>;
    try{
      if(!guard.record)return rejected();
      const scope=guard.record;
      admission=await withTeamExecutionReservation(teamDir,()=>guard.assertCurrent("effect"),
        ()=>admitDirectMessage(teamDir,operation,scope,()=>guard.assertCurrent("effect")));
    }catch{return uncertain();}
    let interrupted=false;
    const reserve=<T>(work:()=>Promise<T>)=>withTeamExecutionReservation(teamDir,()=>guard.assertCurrent("effect"),work);
    try{
      // Bind live effects to the originally observed worker ID and session,
      // and distinguish a definite non-running state from a thrown call.
      const sessionId=guard.expectedSessionId;
      const running=guard.expectedStatus==="running";
      if(mode==="steer"&&sessionId&&running){
        await reserve(()=>host.steer(sessionId,text));
        await guard.assertCurrent("receipt");
        // Record the audit only after an acknowledged steer. If recording
        // fails, the operation is unknown, never retried via the mailbox.
        const recorded=await withTeamExecutionReservation(teamDir,()=>guard.assertCurrent("receipt"),()=>writeToMailbox(to,
          {from:"human",text,summary,timestamp:new Date().toISOString()},rawTeamName,{recordAsRead:true,assertCurrent:()=>guard.assertCurrent("receipt")}));
        if(!recorded) return uncertain();
        await guard.assertCurrent("receipt");
        await admission.settle({modeUsed:"steer",outcome:"steered",messageId:null,interrupted:false},()=>guard.assertCurrent("receipt"));
        return NextResponse.json({...echo,ok:true,to,modeRequested:mode,modeUsed:"steer",outcome:"steered"},noStore);
      }
      if(mode==="interrupt"&&sessionId&&(running||guard.expectedStatus==="queued")){
        await reserve(()=>host.stop(sessionId));
        interrupted=true;
        // Stop can legitimately advance worker status/generation. Recheck
        // the original identity first, then admit a new guarded mailbox step.
        await guard.assertCurrent("receipt");
        const original=guard.record;
        const next=await makeGuard();
        if(!original||!next.record||original.planId!==next.record.planId||original.origin!==next.record.origin||
          original.joinedAt!==next.record.joinedAt)return uncertain();
        await guard.assertCurrent("receipt");
        guard=next;await guard.assertCurrent("effect");
      }
      const receipt=await bus.send({from:"human",to,body:text,summary,guard});
      await guard.assertCurrent("receipt");
      if(receipt.outcome!=="buffered"&&receipt.outcome!=="woken")return uncertain();
      const modeUsed=interrupted?"interrupt":"followup";
      await admission.settle({modeUsed,outcome:receipt.outcome,messageId:receipt.messageId,interrupted},()=>guard.assertCurrent("receipt"));
      return NextResponse.json({...echo,ok:true,to,modeRequested:mode,modeUsed,
        outcome:receipt.outcome,messageId:receipt.messageId,interrupted},noStore);
    }catch{return uncertain();}
  }

  // Legacy clients do not provide an incarnation, but still pin the
  // observed directory and roster before direct live effects. The scoped UI
  // above is the stronger generation/one-time admission boundary.
  const legacyDirectory=await lstat(teamDir).catch(()=>null);
  const assertLegacyCurrent=async()=>{
    const current=await lstat(teamDir);
    const roster=await readTeamConfigSnapshot(teamDirName,true);
    if(!legacyDirectory?.isDirectory()||legacyDirectory.isSymbolicLink()||!current.isDirectory()||current.isSymbolicLink()
      ||legacyDirectory.dev!==current.dev||legacyDirectory.ino!==current.ino||JSON.stringify(roster)!==JSON.stringify(config))throw Error("Team identity changed");
  };
  const legacyReserve=<T>(sessionId:string,work:()=>Promise<T>)=>withTeamExecutionReservation(teamDir,async()=>{
    await assertLegacyCurrent();
    const decision=await teamExecutionDecision(rawTeamName,"wake",{name:to,sessionId},teamDir);
    if(!decision.allowed)throw Error("Team execution not allowed");
  },work);
  if (mode === "steer") {
    // 审计留痕：写入收件箱并标记已读，再直接调用 host.steer 注入当前运行轮。
    const entry = await lifecycle.get(to);
    const configMember = config.members.find((m) => m.name === to);
    const sessionId = entry?.sessionId ?? configMember?.sessionId;
    if (sessionId && entry?.status === "running") {
      try {
        await legacyReserve(sessionId,()=>host.steer(sessionId,text));
        await assertLegacyCurrent();
        const recorded=await writeToMailbox(
          to,
          { from: "human", text, summary, timestamp: new Date().toISOString() },
          teamDirName,
          { recordAsRead: true,assertCurrent:assertLegacyCurrent },
        );
        if(!recorded)return uncertain();
        return NextResponse.json(
          { ok: true, to, modeRequested: mode, modeUsed: "steer", outcome: "steered" },
          { headers: { "Cache-Control": "no-store" } },
        );
      } catch (error) {
        // Once attempted, a throw cannot prove that the live turn did not
        // receive the correction. Never re-inject the same text as followup.
        void error;
        return uncertain();
      }
    }
    // 非运行态：如实说明无法 steer，降级为 followup 投递。
    const receipt = await bus.send({ from: "human", to, body: text, summary });
    return NextResponse.json(
      {
        ok: receipt.outcome !== "failed",
        to,
        modeRequested: mode,
        modeUsed: "followup",
        outcome: receipt.outcome,
        fallbackReason: `member is not running (status: ${entry?.status ?? "unknown"})`,
        ...(receipt.error ? { error: receipt.error } : {}),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (mode === "interrupt") {
    const entry = await lifecycle.get(to);
    const configMember = config.members.find((m) => m.name === to);
    const sessionId = entry?.sessionId ?? configMember?.sessionId;
    let interrupted = false;

    if (sessionId && (entry?.status === "running" || entry?.status === "queued" as string)) {
      try {
        await legacyReserve(sessionId,()=>host.stop(sessionId));
        await assertLegacyCurrent();
        interrupted = true;
      } catch (error) {
        void error;
        return uncertain();
      }
    }
    const receipt = await bus.send({ from: "human", to, body: text, summary });
    // teamDir kept referenced for future audit extension if needed.
    void teamDir;
    return NextResponse.json(
      {
        ok: receipt.outcome !== "failed",
        to,
        modeRequested: mode,
        modeUsed: interrupted ? "interrupt" : "followup",
        outcome: receipt.outcome,
        interrupted,
        ...(receipt.error ? { error: receipt.error } : {}),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  // followup（含单发 / "*" 广播 / "@idle" 空闲群发）
  const receipt = await bus.send({ from: "human", to, body: text, summary });
  return NextResponse.json(
    {
      ok: receipt.outcome !== "failed",
      to,
      modeRequested: mode,
      modeUsed: "followup",
      outcome: receipt.outcome,
      ...(receipt.targets ? { targets: receipt.targets } : {}),
      ...(receipt.error ? { error: receipt.error } : {}),
    },
    { status: receipt.outcome === "failed" ? 502 : 200, headers: { "Cache-Control": "no-store" } },
  );
}
