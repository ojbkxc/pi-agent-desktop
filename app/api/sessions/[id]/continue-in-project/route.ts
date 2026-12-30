import { NextResponse } from "next/server";
import { continueChatInProject, parseChatContinuationRequest } from "@/lib/chat-continuation";
import { chatContinuationPort } from "@/lib/chat-continuation-runtime";
import { hasJsonContentType, isApiRequestAllowed, readJsonBody } from "@/lib/request-security";

export const runtime = "nodejs";

/** Copy a chat into its chosen project without moving the original chat. */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const read = await readJsonBody(req);
  if (!read.ok) return read.response;
  const parsed = parseChatContinuationRequest(id, read.body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const result = await continueChatInProject(chatContinuationPort, parsed.request);
  return NextResponse.json(result.body, { status: result.status });
}
