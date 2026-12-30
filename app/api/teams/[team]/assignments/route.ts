import { observeAssignmentCustody } from "@/lib/team-engine/assignmentCustodyScope";
import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import {
  dispatchAssignment,
  dispatchViaBus,
  AssignmentConflictError,
  AssignmentCustodyRecoveryConflict,
  AssignmentScopeConflict,
  AssignmentRuntimeBlocked,
  AssignmentDeliveryUncertain,
  AssignmentNotFoundError,
  isValidTicketId,
  type DispatchAssignmentInput,
} from "@/lib/agent-teams-assignments";
import { readTeamConfigSnapshot, teamDirFor } from "@/lib/agent-teams-swimlane-store";
import { createAssignmentScope, parseAssignmentScope } from "@/lib/agent-teams-assignment-scope";
import { TeamTicketError } from "@/lib/team-engine/teamTickets";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/**
 * POST /api/teams/[team]/assignments —— 工单首次分配 / 改派（#54）。
 *
 * 首次分配：{ clientRequestId, ticketId, toMember, note? }
 * 改派：    { clientRequestId, ticketId, assignmentId, toMember, note?, expectedUpdatedAt }
 * 返回 { ok, ticketId, assignment:{ id, assignee, status, updatedAt }, delivery:{ to, outcome, error? } | { to, skipped:"already-delivered" }, warnings?, error? }。
 *
 * 语义（v5 设计钉死）：持久化归属 + 真正通知/唤醒接手成员（绝不只写盘）；幂等按
 * clientRequestId sidecar 多记录精确指纹；running（含 orphan-running）改派 409；
 * delivery.outcome 的 UI 文案契约：woken = 「已投递，唤醒中」（#flush void 且 wake
 * 失败被吞，teamBus.js:326-345——不得标「已执行」）。
 */

interface AssignmentsBody {
  clientRequestId?: unknown;
  ticketId?: unknown;
  assignmentId?: unknown;
  recoverCustody?: unknown;
  toMember?: unknown;
  note?: unknown;
  expectedUpdatedAt?: unknown;
  identity?: unknown;
  target?: unknown;
}

function asString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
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
  const teamDirName = decodeURIComponent(team);

  let body: AssignmentsBody;
  try {
    body = await req.json() as AssignmentsBody;
  } catch {
    return NextResponse.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "请求体必须是 JSON 对象" }, { status: 400 });
  }
  const clientRequestId = asString(body.clientRequestId, 128);
  const ticketId = asString(body.ticketId, 128);
  const toMember = asString(body.toMember, 64);
  if (!clientRequestId || !ticketId || !toMember) {
    return NextResponse.json(
      { error: "clientRequestId、ticketId、toMember 必填且长度受限（128/128/64）" },
      { status: 400 },
    );
  }
  if (!isValidTicketId(ticketId)) {
    return NextResponse.json({ error: "ticketId 含非法字符" }, { status: 400 });
  }
  const isReassign = typeof body.assignmentId === "string" && body.assignmentId.length > 0;
  const assignmentId = isReassign ? asString(body.assignmentId, 128) : null;
  if (isReassign && !assignmentId) {
    return NextResponse.json({ error: "assignmentId 长度受限（128）" }, { status: 400 });
  }
  const note = typeof body.note === "string" ? body.note.slice(0, 2000) : undefined;
  const expectedUpdatedAtRaw = body.expectedUpdatedAt;
  const expectedUpdatedAt = typeof expectedUpdatedAtRaw === "number" && Number.isFinite(expectedUpdatedAtRaw)
    ? expectedUpdatedAtRaw
    : undefined;
  if (isReassign && expectedUpdatedAt === undefined) {
    return NextResponse.json({ error: "改派必须带 expectedUpdatedAt（读取工单时的 assignment.updatedAt）" }, { status: 400 });
  }

  const hasClientScope = body.identity !== undefined || body.target !== undefined;
  const clientScope = hasClientScope ? parseAssignmentScope(body.identity, body.target, toMember) : null;
  if (hasClientScope && !clientScope) {
    return NextResponse.json({ error: "identity 与 target 必须包含团队身份、成员 name/memberId/expectedSessionId" }, { status: 400 });
  }
  if(body.recoverCustody!==undefined && (body.recoverCustody!==true || !clientScope || !isReassign)){
    return NextResponse.json({error:"恢复旧归属必须显式 recoverCustody:true、改派 ID 和当前精确团队/成员身份",code:"assignment_custody_recovery_invalid"},{status:400});
  }
  const echo = clientScope ? { ...(body.recoverCustody===true?{recoverCustody:true}:{}), team:teamDirName, action:isReassign ? "reassign" : "assign",
    clientRequestId,ticketId,identity:clientScope.identity,target:clientScope.target } : {};
  const config = await readTeamConfigSnapshot(teamDirName);
  if (!config) {
    return NextResponse.json({ error: "团队不存在" }, { status: 404 });
  }
  const teamDir = teamDirFor(teamDirName);
  const rawTeamName = config.rawName;

  const input: DispatchAssignmentInput = {
    action: isReassign ? "reassign" : "assign",
    ...(body.recoverCustody===true?{recoverCustody:true as const}:{}),
    clientRequestId,
    ticketId,
    ...(assignmentId ? { assignmentId } : {}),
    toMember,
    ...(note !== undefined ? { note } : {}),
    ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
  };

  try {
    if (!clientScope && !config.members.some(member => member.name === toMember)) throw new AssignmentNotFoundError(`接手成员「${toMember}」不在团队名册中`);
    const guard = await createAssignmentScope({teamDirName,teamDir,rawName:rawTeamName,toMember,...(clientScope?{client:clientScope}:{})});
    const deps = {
      teamDir,
      scope: guard.record,
      assertScope: guard.assertCurrent,
      observeCustody: async () => {
        await guard.assertCurrent("effect");
        const custody=await observeAssignmentCustody(rawTeamName,toMember);
        await guard.assertCurrent("effect");
        return custody;
      },
      rawTeamName,
      // route 时刻快照（回退用）；真实判定在票锁内经 roster() 重读（lead 复核）。
      memberNames: config.members.map((member) => member.name),
      roster: async () => {
        // 团队消失/损坏 => 返回 null（核心侧如实失败，**不回退旧快照后照常派发**——
        // lead 复核：过期名册派发会把活派给已删成员造成孤儿）。
        if (clientScope) { await guard.assertCurrent("receipt"); return {names:[toMember]}; }
        const fresh = await readTeamConfigSnapshot(teamDirName);
        return fresh
          ? { names: fresh.members.map((member) => member.name) }
          : null;
      },
      now: () => Date.now(),
      uuid: () => randomUUID(),
      send: (to: string, bodyText: string, summary: string, assertAssignmentCurrent:()=>Promise<void>) =>
        dispatchViaBus(teamDirName, rawTeamName, to, bodyText, summary, guard, assertAssignmentCurrent),
    };
    const result = await dispatchAssignment(deps, input);
    return NextResponse.json({ ...echo, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AssignmentScopeConflict || error instanceof AssignmentCustodyRecoveryConflict || error instanceof AssignmentDeliveryUncertain || error instanceof AssignmentRuntimeBlocked) {
      return NextResponse.json({ ...echo, ok:false, error:error.message, code:error.code }, { status:409, headers:{"Cache-Control":"no-store"} });
    }
    if (error instanceof TeamTicketError) {
      return NextResponse.json({ ...echo, error: error.message }, { status: error.status, headers: { "Cache-Control": "no-store" } });
    }
    if (error instanceof AssignmentNotFoundError) {
      return NextResponse.json({ ...echo, error: error.message }, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    if (error instanceof AssignmentConflictError) {
      return NextResponse.json({ ...echo, error: error.message }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    return NextResponse.json(
      { error: `分配失败：${error instanceof Error ? error.message : String(error)}` },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
