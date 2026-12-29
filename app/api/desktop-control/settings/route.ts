import { NextResponse } from "next/server";
import { isLocalRequest } from "@/lib/remote-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import {
  isDesktopControlApprovalMode,
  readDesktopControlSettings,
  writeDesktopControlSettings,
} from "@/lib/desktop-control/settings";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Settings are tiny: two fields. Bound the body before parsing (write-route
// convention: origin guard → 415 → bounded read → 400 JSON → 400 fields → 500).
const MAX_SETTINGS_BODY_BYTES = 4 * 1024;
const NO_STORE = { "Cache-Control": "no-store" } as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  return NextResponse.json(readDesktopControlSettings(), { headers: NO_STORE });
}

/**
 * PUT body: `{ enabled?: boolean, approvalMode?: "sensitive" | "all" }`.
 * Partial updates keep the field that was not sent. Turning desktop control on
 * grants access to this computer's screen, mouse and keyboard, so only this
 * computer may change it (same rule as command approval).
 */
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!isLocalRequest(req)) {
    return NextResponse.json(
      { error: "Desktop control can only be changed on this computer." },
      { status: 403 },
    );
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  let parsed: unknown;
  try {
    parsed = await parseJsonWithinLimit(req, MAX_SETTINGS_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: "Request body too large" }, { status: 413 });
    }
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (parsed === null) {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!isPlainObject(parsed)) {
    return NextResponse.json({ error: "body must be a JSON object" }, { status: 400 });
  }

  const unknownKey = Object.keys(parsed).find((key) => key !== "enabled" && key !== "approvalMode");
  if (unknownKey !== undefined) {
    return NextResponse.json(
      { error: "body may only contain enabled and approvalMode" },
      { status: 400 },
    );
  }
  const { enabled, approvalMode } = parsed;
  if (enabled === undefined && approvalMode === undefined) {
    return NextResponse.json({ error: "No desktop control settings provided" }, { status: 400 });
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
  }
  if (approvalMode !== undefined && !isDesktopControlApprovalMode(approvalMode)) {
    return NextResponse.json(
      { error: 'approvalMode must be one of "sensitive", "all"' },
      { status: 400 },
    );
  }

  try {
    const current = readDesktopControlSettings();
    const saved = writeDesktopControlSettings({
      enabled: typeof enabled === "boolean" ? enabled : current.enabled,
      approvalMode: isDesktopControlApprovalMode(approvalMode) ? approvalMode : current.approvalMode,
    });
    return NextResponse.json(saved, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
