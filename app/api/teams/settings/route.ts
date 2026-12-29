import { NextResponse } from "next/server";
import {
  isPlanApprovalMode,
  resolveTeamPlanApprovalMode,
  setTeamPlanApprovalMode,
  TEAM_PLAN_APPROVAL_ENV,
} from "@/lib/agent-teams-settings";
import { isLocalRequest } from "@/lib/remote-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/**
 * GET /api/teams/settings —— 读取团队全局策略设置（当前含 planApprovalMode）。
 */
export async function GET() {
  const resolution = resolveTeamPlanApprovalMode();
  return NextResponse.json(
    {
      ...resolution,
      envName: TEAM_PLAN_APPROVAL_ENV,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * PUT /api/teams/settings —— 保存团队全局策略设置（仅限本机）。
 * body: { planApprovalMode: "review" | "auto" }
 */
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!isLocalRequest(req)) {
    return NextResponse.json({ error: "Team settings can only be changed on this computer." }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: { planApprovalMode?: unknown };
  try {
    body = (await req.json()) as { planApprovalMode?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!isPlanApprovalMode(body?.planApprovalMode)) {
    return NextResponse.json(
      { error: "planApprovalMode must be \"review\" or \"auto\"" },
      { status: 400 },
    );
  }
  const resolution = setTeamPlanApprovalMode(body.planApprovalMode);
  return NextResponse.json(
    {
      ...resolution,
      envName: TEAM_PLAN_APPROVAL_ENV,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
