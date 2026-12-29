import { NextResponse } from "next/server";
import { admitApproval } from "@/lib/agent-teams-plan-approval";
import { readTeamPlanView } from "@/lib/agent-teams-plan-store";
import { buildUserApprovalPrompt, checkPlanIdentity, desktopApprovalRequestId, isApproveDisabled } from "@/lib/agent-teams-plan";
import { resolveTeamLeadSession, readTeamConfigSnapshot, UNKNOWN_LEAD_SESSION } from "@/lib/agent-teams-swimlane-store";
import { teamExecutionDecision } from "@/lib/team-engine/teamExecutionGate";
import { defaultDeliver } from "@/lib/agent-teams-unattended-runtime";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/**
 * POST /api/teams/[team]/plan/approve —— 用户在计划卡上点「批准」。
 *
 * **不写 plan.json**：真正的 approve 是 lead 的 `team_plan` 工具（原子写 approvedSnapshot +
 * launch.status=pending），而 launch 要 TeamHost 逐个 spawn 子会话——桌面都没有这两样能力。
 * 自写盘会漏掉 approvedSnapshot，`isTeamExecutionApproved()` 判定 false，团队起不来。
 *
 * 所以这里先记录独占投递意图，再把批准指令**投递给 lead 会话**（复用兜底提醒同一条投递链路，lead
 * 不在会先 revive），由 lead 用 team_plan 分两步执行 approve → launch。幂等键由 planId +
 * revision 确定性生成（上游 A8：同 requestId 会先于 revision/state 校验直接 committed=false，
 * 随机 id 会导致重复批准）。
 *
 * 三重门（与其它会触发副作用的 POST 路由一致）：
 * - host/Origin 校验：挡掉跨站页面借用户浏览器发起的「批准」（本路由会让 lead 立刻 spawn
 *   一整个团队，是最贵的副作用之一）；
 * - `application/json`：挡掉表单/text-plain 的「简单请求」CSRF（那种请求不触发预检，也不
 *   被 Origin 头覆盖）；
 * - **不**要求 `isLocalRequest`：中继手机/Tailscale 上的用户也该能批准自己团队的计划，
 *   投递目标仍是本机的 lead 会话（与远程用户发一条聊天消息等价）。
 *
 * body: { planId, sessionId, incarnationId, expectedRevision, requestId? }
 * 返回: { ok, requestId, approvalDelivery?, reason? }。未知投递不自动重发；plan.json 不被修改。
 */
interface ApproveBody {
  planId?: unknown;
  sessionId?: unknown;
  incarnationId?: unknown;
  expectedRevision?: unknown;
  requestId?: unknown;
}

const asNonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

export async function POST(
  req: Request,
  { params }: { params: Promise<{ team: string }> },
) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ ok: false, reason: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json(
      { ok: false, reason: "Content-Type must be application/json" },
      { status: 415 },
    );
  }
  const { team } = await params;

  let body: ApproveBody;
  try {
    body = (await req.json()) as ApproveBody;
  } catch {
    return NextResponse.json({ ok: false, reason: "invalid JSON body" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ ok: false, reason: "expected a JSON object" }, { status: 400 });
  }
  const planId = asNonEmptyString(body.planId);
  const sessionId = asNonEmptyString(body.sessionId);
  const incarnationId = asNonEmptyString(body.incarnationId);
  const expectedRevision =
    typeof body.expectedRevision === "number" && Number.isFinite(body.expectedRevision)
      ? body.expectedRevision
      : null;
  if (!planId || !sessionId || !incarnationId || expectedRevision === null) {
    return NextResponse.json(
      { ok: false, reason: "planId / sessionId / incarnationId / expectedRevision are required" },
      { status: 400 },
    );
  }

  const plan = await readTeamPlanView(team);
  if (!plan) {
    return NextResponse.json({ ok: false, reason: "plan not found" }, { status: 404 });
  }
  // 乐观并发：identity 四字段必须与磁盘一致（对齐 pi-team requireCurrent）。
  const identityCheck = checkPlanIdentity(plan, { planId, sessionId, incarnationId, expectedRevision });
  if (!identityCheck.ok) {
    return NextResponse.json({ ok: false, reason: identityCheck.reason }, { status: 409 });
  }
  if (plan.state !== "review_pending") {
    return NextResponse.json(
      { ok: false, reason: `plan is not awaiting review (state ${plan.state})` },
      { status: 409 },
    );
  }

  // 幂等键只认 planId + revision 的确定性值。调用方**可以**传 requestId，但只要跟确定性
  // 值不一致就一律 400：上游对同一个 requestId 会在 revision/state 校验之前直接返回
  // committed=false，一个随机/过期 id 会让「批准」看起来成功、实际什么都没派发。
  const requestId = desktopApprovalRequestId(plan);
  const suppliedRequestId = asNonEmptyString(body.requestId);
  if (suppliedRequestId && suppliedRequestId !== requestId) {
    return NextResponse.json(
      {
        ok: false,
        reason: `requestId must be the deterministic value ${requestId} (planId + revision); a random id silently skips the upstream revision check`,
      },
      { status: 400 },
    );
  }

  // A real plan lead must never be silently replaced by a different team's lead.
  // Historical placeholder plans can use a resolved lead, but a placeholder is
  // not an address. With neither, block before any wake or delivery.
  const resolvedLead = await resolveTeamLeadSession(team);
  const recordedLead = plan.sessionId === UNKNOWN_LEAD_SESSION ? null : plan.sessionId;
  if (recordedLead && resolvedLead && recordedLead !== resolvedLead) {
    return NextResponse.json({ ok: false, reason: "计划与团队的负责人会话不一致，请刷新并核对后再批准。" }, { status: 409 });
  }
  const deliverTo = recordedLead ?? resolvedLead;
  if (!deliverTo || deliverTo === UNKNOWN_LEAD_SESSION) {
    return NextResponse.json({ ok: false, reason: "无法确认团队负责人会话；此次批准未投递。" }, { status: 409 });
  }
  // Resolving a placeholder may involve reading session history. Don't dispatch
  // an old approval if the plan was replaced, edited or cancelled in the meantime.
  const current = await readTeamPlanView(team);
  if (!current || !checkPlanIdentity(current, { planId, sessionId, incarnationId, expectedRevision }).ok
    || current.state !== "review_pending") {
    return NextResponse.json({ ok: false, reason: "plan changed; refresh before approving" }, { status: 409 });
  }
  if (!current.members.length || isApproveDisabled(current)) {
    return NextResponse.json({ ok: false, reason: "计划缺少成员、成员名无效或任务未分配，请修正后再批准。" }, { status: 409 });
  }
  const identity = { planId, sessionId, incarnationId, expectedRevision };
  const config=await readTeamConfigSnapshot(team,true).catch(()=>null);
  if(!config?.rawName)return NextResponse.json({ok:false,requestId,reason:"团队身份不可核对"},{status:409});
  const gate=await teamExecutionDecision(config.rawName,"auto-prompt",{sessionId:deliverTo});
  if(!gate.allowed)return NextResponse.json({ok:false,requestId,reason:gate.reason},{status:409});
  let admission: Awaited<ReturnType<typeof admitApproval>>;
  try {
    admission = await admitApproval(team, identity, deliverTo, requestId);
  } catch {
    return NextResponse.json({ ok: false, requestId, reason: "无法持久化批准意图；没有投递，请检查团队目录。" }, { status: 503 });
  }
  if (!admission.admitted) {
    const reason = admission.state === "delivered"
      ? "该版本的批准已投递，尚不代表计划已执行。请查看负责人会话和实际计划状态，不会重复投递。"
      : admission.state === "not-delivered"
        ? "该版本审批前计划已发生变化，未投递。请刷新并重新审阅当前计划。"
        : "该版本存在批准记录，尚无法确认投递结果。请查看负责人会话与计划状态；不会自动重发。如确认需要重新批准，请重新提交计划供用户审阅。";
    return NextResponse.json({ ok: false, requestId, approvalDelivery: admission.state, reason }, { status: 409 });
  }
  // Admission required an asynchronous disk write; reject an obsolete review
  // again before delivering. A later change is still possible outside this
  // desktop boundary, so the prompt constrains the reviewed revision as well.
  const latest = await readTeamPlanView(team);
  if (!latest || !checkPlanIdentity(latest, identity).ok || latest.state !== "review_pending" || isApproveDisabled(latest)) {
    await admission.finish("not-delivered").catch(() => undefined);
    return NextResponse.json({ ok: false, requestId, reason: "plan changed; refresh before approving" }, { status: 409 });
  }
  const finalGate=await teamExecutionDecision(config.rawName,"auto-prompt",{sessionId:deliverTo});
  if(!finalGate.allowed){await admission.finish("not-delivered").catch(()=>undefined);return NextResponse.json({ok:false,requestId,reason:finalGate.reason},{status:409});}
  const prompt = buildUserApprovalPrompt(latest);
  let result: Awaited<ReturnType<typeof defaultDeliver>>;
  try {
    result = await defaultDeliver(deliverTo, prompt,config.rawName);
  } catch {
    result = { ok: false, reason: "投递异常" };
  }
  try {
    await admission.finish(result.ok ? "delivered" : "unknown");
  } catch {
    return NextResponse.json({ ok: false, requestId, reason: "投递回执无法保存；结果待确认，请查看负责人会话，勿重复批准。" }, { status: 502 });
  }
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, requestId, approvalDelivery: "unknown", reason: `${result.reason ?? "delivery failed"}；请检查负责人会话与计划状态，不会自动重发。` },
      { status: 502 },
    );
  }
  // 回一份投递后立刻读到的计划视图：客户端据此省掉「等下一轮 2s 轮询才发现状态变了」。
  // 读失败不影响投递本身——批准已经送达，这里只是让界面早一点知道。
  const after = await readTeamPlanView(team).catch(() => null);
  return NextResponse.json({ ok: true, requestId, approvalDelivery: "delivered", plan: after ?? undefined });
}
