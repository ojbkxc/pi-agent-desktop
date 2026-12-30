import { NextResponse } from "next/server";
import { defaultAgentDir } from "@/lib/agent-dir";
import type {
  McpErrorResponse,
  McpRefusalReason,
} from "@/lib/api-types";
import { isProjectTrustReviewKey, projectTrustReviewStillCurrent, readProjectTrustReview } from "@/lib/project-trust-review";
import { isMcpEntryRefusal, validateMcpProject } from "@/lib/mcp-entry-request";
import { invalidateModelsCache } from "@/lib/models-cache";
import { getProjectTrustStatus, trustProject } from "@/lib/project-trust";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { destroyRpcSessionsForCwd, hasBusyRpcSessionForCwd } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

function refusal(status: number, reason: McpRefusalReason, error: string) {
  return NextResponse.json({ error, reason } satisfies McpErrorResponse, { status });
}

/**
 * The folder, checked as Settings › MCP's routes check theirs
 * (`validateMcpProject()`): absolute, inside the allowed roots as given, then
 * a directory. A relative path is refused rather than resolved against the
 * server process's own folder, and a folder outside the roots gets 403
 * whether or not it exists.
 */
async function validateCwd(value: unknown): Promise<
  { cwd: string; allowedRoots: Set<string> } | { response: NextResponse }
> {
  const result = await validateMcpProject(value);
  if (isMcpEntryRefusal(result)) return { response: NextResponse.json(result.body, { status: result.status }) };
  return result;
}

// GET /api/project-trust?cwd=<folder>: the trust status, and the servers the
// project's `.pi/mcp.json` declares, so the trust dialog lists what trusting
// would connect before anyone trusts the folder (ADR 0006). The listing reads
// the files only, like GET /api/mcp: no server is spawned, no value resolved,
// no `!command` run, and env and header values never leave the server.
export async function GET(req: Request) {
  const result = await validateCwd(new URL(req.url).searchParams.get("cwd"));
  if ("response" in result) return result.response;
  const review = await readProjectTrustReview({ agentDir: defaultAgentDir(), cwd: result.cwd, allowedRoots: result.allowedRoots });
  return NextResponse.json(review.body, { status: review.status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return refusal(403, "request-denied", "Untrusted API request");
  if (!hasJsonContentType(req)) return refusal(415, "content-type", "Content-Type must be application/json");
  try {
    // A body that is not JSON names no cwd.
    const body = await req.json().catch(() => null) as { cwd?: unknown; reviewKey?: unknown } | null;
    const result = await validateCwd(body?.cwd);
    if ("response" in result) return result.response;

    const agentDir = defaultAgentDir();
    let current;
    try { current = getProjectTrustStatus(result.cwd, agentDir); }
    catch { return refusal(409, "trust-unreadable", "Could not read the project trust store"); }
    if (!current.requiresTrust) {
      return refusal(409, "trust-not-required", "This project has no resources that require trust");
    }
    if (hasBusyRpcSessionForCwd(result.cwd)) {
      return refusal(409, "session-busy", "Wait for the active session to finish before trusting this project");
    }

    if (!isProjectTrustReviewKey(body?.reviewKey)) {
      return refusal(409, "trust-review-required", "Review the current project configuration before trusting it");
    }
    const scope = { agentDir, cwd: result.cwd, allowedRoots: result.allowedRoots };
    const review = await readProjectTrustReview(scope);
    if (review.status !== 200) return refusal(409, "trust-unreadable", "Could not read the project trust store");
    if (review.body.reviewKey !== body.reviewKey) {
      return refusal(409, "trust-review-changed", "Project trust or configuration changed; review it again before trusting");
    }
    // Listing may have awaited SDK internals. Recheck the active session
    // boundary immediately before the synchronous grant.
    if (hasBusyRpcSessionForCwd(result.cwd)) {
      return refusal(409, "session-busy", "Wait for the active session to finish before trusting this project");
    }
    if (!projectTrustReviewStillCurrent(scope, review.evidence)) {
      return refusal(409, "trust-review-changed", "Project trust or configuration changed; review it again before trusting");
    }
    const status = trustProject(result.cwd, agentDir);
    invalidateModelsCache();
    await destroyRpcSessionsForCwd(result.cwd);
    return NextResponse.json(status);
  } catch {
    return refusal(500, "internal", "Could not update project trust");
  }
}
