import { NextResponse } from "next/server";
import { parseSkillToggleCommand } from "@/lib/skill-control";
import { skillControl } from "@/lib/skill-control-runtime";
import { hasJsonContentType, isApiRequestAllowed, readJsonBody } from "@/lib/request-security";

export const dynamic = "force-dynamic";

// GET /api/skills?cwd=<path>: the real SDK catalogue with opaque edit keys
// for editable entries. The route never exposes a provider/runtime object.
export async function GET(req: Request) {
  const cwd = new URL(req.url).searchParams.get("cwd");
  if (!cwd) return NextResponse.json({ error: "cwd required" }, { status: 400 });
  const result = await skillControl.read(cwd);
  return result.ok ? NextResponse.json(result.value, { headers: { "Cache-Control": "no-store" } })
    : NextResponse.json({ error: result.error }, { status: result.status });
}

// PATCH /api/skills — only a currently discovered skill in the reviewed cwd.
// Single: { cwd, filePath, toggleKey, disableModelInvocation }.
// Batch: { cwd, filePaths, toggleKeys, disableModelInvocation } with separate
// per-file results. No arbitrary Markdown path write or legacy keyless grant.
export async function PATCH(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  const read = await readJsonBody(req);
  if (!read.ok) return read.response;
  const parsed = parseSkillToggleCommand(read.body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const result = await skillControl.toggle(parsed.value);
  return result.ok ? NextResponse.json(result.value) : NextResponse.json({ error: result.error }, { status: result.status });
}
