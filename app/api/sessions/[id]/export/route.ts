import { NextResponse } from "next/server";
import { exportSavedSession, sessionExportDisposition } from "@/lib/session-export";
import { sessionExportPort } from "@/lib/session-export-runtime";

export const runtime = "nodejs";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const inline = new URL(req.url).searchParams.get("inline") === "1";
  const result = await exportSavedSession(id, sessionExportPort);

  if (result.status === "exported") {
    // Serve the SDK's original HTML verbatim, including its interactive
    // Markdown viewer and JSONL download. Never patch the upstream template.
    return new Response(result.html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": sessionExportDisposition(result.fileName, inline),
        "Cache-Control": "no-store",
        "Content-Security-Policy": "frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      },
    });
  }
  const [status, error] = result.status === "not_found" ? [404, "Session not found"] as const
    : result.status === "source_changed" ? [409, "Session changed during export"] as const
      : [500, "Failed to export session"] as const;
  return NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}
