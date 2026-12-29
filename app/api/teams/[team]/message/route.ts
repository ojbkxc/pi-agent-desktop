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
  const teamDirName = decodeURIComponent(team);

  let body: DirectMessageBody;
  try {
    body = (await req.json()) as DirectMessageBody;
  } catch {
    return NextResponse.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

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

  if (mode === "steer") {
    // 审计留痕：写入收件箱并标记已读，再直接调用 host.steer 注入当前运行轮。
    const entry = await lifecycle.get(to);
    const configMember = config.members.find((m) => m.name === to);
    const sessionId = entry?.sessionId ?? configMember?.sessionId;
    if (sessionId && entry?.status === "running") {
      try {
        await writeToMailbox(
          to,
          { from: "human", text, summary, timestamp: new Date().toISOString() },
          teamDirName,
          { recordAsRead: true },
        );
        await host.steer(sessionId, text);
        return NextResponse.json(
          { ok: true, to, modeRequested: mode, modeUsed: "steer", outcome: "steered" },
          { headers: { "Cache-Control": "no-store" } },
        );
      } catch (error) {
        // 成员刚结束或宿主不支持实时 steer 时，如实回退为 followup 入箱。
        const receipt = await bus.send({ from: "human", to, body: text, summary });
        return NextResponse.json(
          {
            ok: receipt.outcome !== "failed",
            to,
            modeRequested: mode,
            modeUsed: "followup",
            outcome: receipt.outcome,
            fallbackReason: error instanceof Error ? error.message : String(error),
            ...(receipt.error ? { error: receipt.error } : {}),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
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
    let stopWarning: string | undefined;
    if (sessionId && (entry?.status === "running" || entry?.status === "queued" as string)) {
      try {
        await host.stop(sessionId);
        interrupted = true;
      } catch (error) {
        stopWarning = error instanceof Error ? error.message : String(error);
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
        ...(stopWarning ? { stopWarning } : {}),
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
