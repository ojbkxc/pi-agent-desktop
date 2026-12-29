import { NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { isExecutionTeamLookup, readLegacyExecution } from "@/lib/team-contract/read-legacy-execution";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

/** GET only: evidence projection, not a host query or a mutation authorization. */
export async function GET(request: Request, { params }: { params: Promise<{ team: string }> }) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403, headers });
  }
  const { team } = await params;
  if (!isExecutionTeamLookup(team)) return NextResponse.json({ error: "Unknown team" }, { status: 404, headers });
  try {
    const snapshot = await readLegacyExecution(team);
    if (!snapshot) return NextResponse.json({ error: "Unknown team" }, { status: 404, headers });
    return NextResponse.json(snapshot, { headers });
  } catch {
    // No raw parsing errors, absolute paths, prompts or other metadata in the response.
    return NextResponse.json(
      { code: "execution_snapshot_unavailable", error: "Team execution evidence is unavailable. Refresh or inspect team metadata." },
      { status: 503, headers },
    );
  }
}
