// Application-owned HTML export contract. No SDK session or filesystem paths
// are exposed to the caller; the adapter owns discovery and rendering.
export type SessionExportOutcome =
  | { status: "exported"; fileName: string; html: string }
  | { status: "not_found" | "source_changed" | "failed" };

export interface SessionExportPort {
  renderSavedSession(sessionId: string): Promise<SessionExportOutcome>;
}

export async function exportSavedSession(
  sessionId: string, port: SessionExportPort,
): Promise<SessionExportOutcome> {
  if (!sessionId || sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("\0")) {
    return { status: "not_found" };
  }
  try {
    return await port.renderSavedSession(sessionId);
  } catch {
    // Neither an SDK error nor a local path belongs in the HTTP error body.
    return { status: "failed" };
  }
}

function encodeHeaderValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function sessionExportDisposition(fileName: string, inline: boolean): string {
  const fallback = fileName.replace(/[^\x20-\x7E]|["\\;\r\n]/g, "_") || "session.html";
  const disposition = inline ? "inline" : "attachment";
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeHeaderValue(fileName)}`;
}
