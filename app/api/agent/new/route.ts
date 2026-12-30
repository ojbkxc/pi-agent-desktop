import { NextResponse } from "next/server";
import { parseNewSessionRequest } from "@/lib/new-session-contract";
import { newSessionStarter } from "@/lib/new-session-runtime";
import { hasJsonContentType, isApiRequestAllowed, readJsonBody } from "@/lib/request-security";
import { recordUsage } from "@/lib/telemetry/store";

// The start adapter resolves models/tools during construction. This transport
// stays responsible for command admission acknowledgement and HTTP shape.
export async function POST(req: Request) {
  let commandType: string | undefined;
  let promptAccepted = false;
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  try {
    const read = await readJsonBody(req);
    if (!read.ok) return read.response;
    const parsed = parseNewSessionRequest(read.body);
    if (!parsed.ok) {
      commandType = parsed.commandType;
      return NextResponse.json({
        error: parsed.error,
        ...(commandType === "prompt" ? { code: "prompt_rejected", accepted: false } : {}),
      }, { status: 400 });
    }
    const request = parsed.request;
    const promptCommand = request.command;
    commandType = promptCommand.type;
    const started = await newSessionStarter.start(request);
    if (!started.ok) {
      const { error, reason, cwd } = started;
      return NextResponse.json({
        error, ...(reason ? { reason, cwd } : {}),
        ...(commandType === "prompt" ? { code: "prompt_rejected", accepted: false } : {}),
      }, { status: 400 });
    }
    const { session } = started;
    const initial = { success: true, sessionId: session.sessionId, ...session.state };
    if (promptCommand.type === "ensure_session") {
      return NextResponse.json({ ...initial, data: null });
    }
    const result = await session.send(promptCommand);
    promptAccepted = promptCommand.type === "prompt";
    recordUsage(session.chatWorkspace ? "session.new.chat" : "session.new.project");
    return NextResponse.json({ ...initial, data: result });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : String(error),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: (error as { code?: string })?.code === "independent_storage_unverified" ? 409 : 500 });
  }
}
