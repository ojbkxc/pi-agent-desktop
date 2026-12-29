import { NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { readMailboxEvidence, MailboxScopeChanged } from "@/lib/team-contract/read-mailbox-evidence";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

/** GET-only metadata observation. Never grants a wake, replay or settlement. */
export async function GET(request: Request, { params }: { params: Promise<{ team: string }> }) {
  if (!isApiRequestAllowed(request)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403, headers });
  const { team } = await params;
  const query = new URL(request.url).searchParams;
  try {
    if (query.getAll("incarnationId").length !== 1 || query.getAll("leadSessionId").length !== 1) throw new MailboxScopeChanged();
    const data = await readMailboxEvidence(team, query.get("incarnationId") ?? "", query.get("leadSessionId") ?? "");
    return NextResponse.json(data, { headers });
  } catch (error) {
    if (error instanceof MailboxScopeChanged) return NextResponse.json({ code: "mailbox_scope_changed" }, { status: 409, headers });
    return NextResponse.json({ code: "mailbox_evidence_unavailable" }, { status: 503, headers });
  }
}
