// App-owned review evidence for the explicit project trust grant. Not an
// authorization to run a model/tool or a replacement for the SDK trust store.
import { createHmac, randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ProjectMcpListing, ProjectTrustResponse, ProjectTrustStatus, ProjectTrustUnreadableResponse } from "./api-types";
import { canonicalJson } from "./mcp-config-key";
import { isExistingFilePathAllowed } from "./file-access";
import {
  locateProjectMcpConfig, projectMcpConfigCreatePath, PROJECT_MCP_CONFIG_MAX_BYTES,
  readProjectMcpServers, readResolvedConfigFile,
} from "./mcp-config-read";
import { getProjectTrustStatus } from "./project-trust";

export interface ProjectTrustScope {
  agentDir: string;
  cwd: string;
  allowedRoots: Set<string>;
}

export type ProjectTrustReview = { status: 200; body: ProjectTrustResponse; evidence?: string }
  | { status: 500; body: ProjectTrustUnreadableResponse };

// Dedicated capability key, not the MCP listing's config-key HMAC oracle.
// Kept per process (also through hot reload); restart requires a new review.
const REVIEW_SECRET = Symbol.for("pi-web:project-trust-review-secret");
function reviewHmac(value: unknown): string {
  const store = globalThis as Record<symbol, Buffer | undefined>;
  const secret = (store[REVIEW_SECRET] ??= randomBytes(32));
  return createHmac("sha256", secret).update(canonicalJson(value)).digest("base64url");
}

function metadata(path: string): readonly string[] {
  try {
    const resolved = realpathSync(path);
    const info = statSync(resolved, { bigint: true });
    if (!info.isFile()) throw new Error("not a file");
    return [resolved, ...[info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String)];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ["missing"];
    throw error;
  }
}

/** The reviewed project config is bounded by the existing MCP reader's limit.
 * The global config and trust.json only contribute file metadata here: the
 * existing listing/SDK trust reader already obtains their actual semantics.
 * Opaque HMAC (never source text or a plain digest) protects literal values.
 */
function capture(scope: ProjectTrustScope): { status: ProjectTrustStatus; evidence?: string } {
  const trustPath = join(scope.agentDir, "trust.json");
  let trustBefore: readonly string[] | undefined;
  try { trustBefore = metadata(trustPath); } catch { /* no review evidence */ }
  const observed = getProjectTrustStatus(scope.cwd, scope.agentDir);
  const status: ProjectTrustStatus = observed.decisionError === undefined ? observed
    : { ...observed, decisionError: "Could not read the project trust store" };
  if (!status.requiresTrust || status.trusted || status.decisionError) return { status };
  try {
    if (!isExistingFilePathAllowed(scope.cwd, scope.allowedRoots)) return { status };
    const folder = realpathSync(scope.cwd);
    const trustVersion = metadata(trustPath);
    if (!trustBefore || JSON.stringify(trustBefore) !== JSON.stringify(trustVersion)) return { status };
    const globalVersion = metadata(join(scope.agentDir, "mcp.json"));
    const location = locateProjectMcpConfig(scope.cwd, scope.allowedRoots);
    if (location.kind === "refused") return { status };
    const target = location.kind === "found"
      ? { ok: true as const, realPath: location.realPath }
      : projectMcpConfigCreatePath(scope.cwd, scope.allowedRoots);
    if (!target.ok) return { status };
    let projectVersion: unknown;
    if (location.kind === "found") {
      const before = metadata(target.realPath);
      const raw = readResolvedConfigFile(target.realPath, PROJECT_MCP_CONFIG_MAX_BYTES);
      if (!raw.ok || JSON.stringify(before) !== JSON.stringify(metadata(target.realPath))) return { status };
      projectVersion = [target.realPath, before, raw.text];
    } else {
      projectVersion = [target.realPath, "missing"];
    }
    // The SDK store has boolean records, not generations; stat observations
    // additionally detect a write that returned to the same visible state.
    // This is not a cross-process CAS or a complete source-code review.
    return { status, evidence: reviewHmac(["project-trust-evidence-v1", scope.agentDir, folder, status,
      trustVersion, globalVersion, projectVersion]) };
  } catch {
    return { status };
  }
}

async function readListing(scope: ProjectTrustScope): Promise<ProjectMcpListing> {
  try {
    const { file, servers } = await readProjectMcpServers(scope);
    return { mcpFile: file, mcpServers: servers };
  } catch {
    return { mcpServers: [], mcpError: "Could not read project MCP configuration" };
  }
}

function reviewable(listing: ProjectMcpListing): boolean {
  // Do not grant when a file that could contain undisclosed servers could
  // not be enumerated. Syntax/shape diagnostics and individual invalid
  // entries are visible and stay tied to the reviewed contents.
  return !listing.mcpError && !!listing.mcpFile
    && listing.mcpFile.problems.every((problem) => ["unparsable", "invalid-shape", "auto-enable-codemode-invalid"].includes(problem.reason))
    && listing.mcpServers.every((server) => server.validated);
}

/** Obtain the same evidence in GET and in the POST immediately before grant.
 * Capture the snapshot on both sides of asynchronous listing; no key is
 * issued if the evidence changed while the preview was being assembled.
 */
export async function readProjectTrustReview(scope: ProjectTrustScope): Promise<ProjectTrustReview> {
  let before: ReturnType<typeof capture> | undefined;
  try { before = capture(scope); } catch { /* listing must still be available */ }
  const listing = await readListing(scope);
  try {
    const after = capture(scope);
    const reviewKey = before?.evidence !== undefined && before.evidence === after.evidence && reviewable(listing)
      ? reviewHmac(["project-trust-review-v1", after.evidence, listing]) : undefined;
    return {
      status: 200,
      body: { ...after.status, ...listing, ...(reviewKey !== undefined ? { reviewKey } : {}) },
      ...(reviewKey !== undefined ? { evidence: after.evidence } : {}),
    };
  } catch {
    return { status: 500, body: { error: "Could not read the project trust store", reason: "trust-unreadable", ...listing } };
  }
}

export function isProjectTrustReviewKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}


/** Check the internal evidence once more in the grant handler after its last
 * await. A queued second browser grant or a changed folder cannot move past
 * that point on stale evidence. SDK file operations still have no shared
 * transaction with external processes.
 */
export function projectTrustReviewStillCurrent(scope: ProjectTrustScope, evidence: string | undefined): boolean {
  try { return evidence !== undefined && capture(scope).evidence === evidence; }
  catch { return false; }
}
