import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed, readJsonBody } from "@/lib/request-security";
import { isLocalRequest } from "@/lib/remote-access";
import { parseModelProbeRequest } from "@/lib/model-probe-contract";
import { runConfiguredModelProbe } from "@/lib/model-probe-runtime";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ ok: false, error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ ok: false, error: "Content-Type must be application/json" }, { status: 415 });
  }
  const read = await readJsonBody(req);
  if (!read.ok) return read.response;
  const parsed = parseModelProbeRequest(read.body);
  if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  try {
    const reply = await runConfiguredModelProbe(parsed.request, isLocalRequest(req));
    return NextResponse.json(reply.result, { status: reply.status });
  } catch {
    // This also contains a temp-file cleanup failure without reflecting system
    // paths or raw SDK details in an HTTP error.
    return NextResponse.json({ ok: false, error: "Unable to complete the model probe. Check your configuration and try again." }, { status: 500 });
  }
}
