import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed, readJsonBody } from "@/lib/request-security";
import { validateCompactionPolicyPatch } from "@/lib/compaction-settings-api";
import { readCompactionSettingsView } from "@/lib/compaction-settings-port";
import { compactionSettingsPort } from "@/lib/compaction-settings-runtime";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(await readCompactionSettingsView(compactionSettingsPort));
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  const body = await readJsonBody(req);
  if (!body.ok) return body.response;
  const validation = validateCompactionPolicyPatch(body.body);
  if (!validation.ok) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  try {
    return NextResponse.json({ policy: compactionSettingsPort.writePolicy(validation.patch) });
  } catch {
    // JSON parser/IO errors can include stored secrets or absolute paths.
    return NextResponse.json({ error: "Failed to save compaction settings" }, { status: 500 });
  }
}
