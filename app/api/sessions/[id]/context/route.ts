import { NextResponse } from "next/server";
import { existsSync } from "node:fs";
import { resolveSessionPath, openSessionManager } from "@/lib/session-reader";
import { getLiveRpcSession } from "@/lib/rpc-manager";
import { isIndependentSessionStoragePath } from "@/lib/independent-session-storage";
import { attachTranscriptNotices, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";
import { asSessionHistoryEntries, buildSessionContext } from "@/lib/session-history-projection";
import { RustHistoryError, readPersistedRustHistory, rustHistoryAllowed, rustHistoryContext } from "@/lib/session-history-rust-adapter";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const url = new URL(req.url);
  const leafId = url.searchParams.get("leafId") ?? undefined;
  const deferThinking = url.searchParams.has("deferThinking");
  const deferToolResultImages = url.searchParams.has("deferMedia");
  // `tail` caps the ancestor chain returned (default 50); `before` rewinds the
  // walk start to an older entry so the client can page upward without
  // re-fetching the whole active branch.
  const rawTail = Number(url.searchParams.get("tail"));
  const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
  const before = url.searchParams.get("before") ?? undefined;
  // Chat-view loads ask for whole turns so a window never cuts a turn in half;
  // without the flag `tail` is an exact cap on the returned ancestor chain.
  const wholeTurns = url.searchParams.has("wholeTurns");
  const native = url.searchParams.get("rustHistory") === "1";
  const nativeError = (code: string, status: number) => NextResponse.json({ error: "Rust history unavailable", code }, {
    status, headers: { "Cache-Control": "no-store" },
  });
  if (native && !rustHistoryAllowed(url)) return nativeError("disabled", 403);
  if (native && req.signal.aborted) return nativeError("cancelled", 499);
  if (native && ["rustHistory", "historySnapshot", "before", "leafId", "tail"].some(key => url.searchParams.getAll(key).length > 1))
    return nativeError("invalid_request", 400);

  try {
    const liveRpc = getLiveRpcSession(id);
    const filePath = liveRpc ? null : await resolveSessionPath(id);
    if ((!liveRpc && (!filePath || !existsSync(filePath) || !isIndependentSessionStoragePath(filePath))) ||
        (liveRpc?.sessionFile && !isIndependentSessionStoragePath(liveRpc.sessionFile, { allowMissing: true }))) {
      return native ? nativeError("source_unavailable", 404) : NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    if (native) {
      // No live wrapper, mutable SDK fallback, legacy migration or arbitrary
      // renderer path in this explicit independent v3 read experiment.
      if (liveRpc || !filePath) return nativeError("source_unsupported", 409);
      const history = await readPersistedRustHistory(filePath, id, req.signal);
      const branchLeafId = leafId ?? history.getLeafId();
      const result = await rustHistoryContext(history, before ?? branchLeafId, {
        deferThinking, deferToolResultImages, tail, excludeLeaf: Boolean(before), wholeTurns, sessionId: id,
      }, url.searchParams.get("historySnapshot"), req.signal);
      const transcriptNotices = readSessionTranscriptNotices({ entries: history.entries, cwd: history.cwd, leafId: branchLeafId });
      const context = attachTranscriptNotices(result.context, transcriptNotices);
      return NextResponse.json({ context, tail, before: before ?? null, leafId: branchLeafId, historySnapshot: result.historySnapshot,
        historySource: "rust-independent-v3", historySessionId: id }, { headers: { "Cache-Control": "no-store" } });
    }

    const sm = liveRpc?.inner.sessionManager ?? openSessionManager(filePath!);
    // `before` is the oldest entry already on the client; fetch its ancestors
    // only (excludeLeaf) so prepending the page does not duplicate `before`.
    if (sm.getSessionId() !== id) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    const entries = asSessionHistoryEntries(sm.getEntries());
    // Without a leaf, pi's own, as the full read walks from: the reply names it.
    const branchLeafId = leafId ?? sm.getLeafId();
    const transcriptNotices = readSessionTranscriptNotices({
      entries,
      cwd: sm.getHeader()?.cwd ?? "",
      leafId: branchLeafId,
      models: liveRpc?.inner.modelRuntime,
    });
    const context = attachTranscriptNotices(buildSessionContext(entries, before ?? branchLeafId, {
      deferThinking,
      deferToolResultImages,
      tail,
      excludeLeaf: Boolean(before),
      wholeTurns,
      sessionId: id,
    }), transcriptNotices);

    return NextResponse.json({ context, tail, before: before ?? null, leafId: branchLeafId });
  } catch (error) {
    if (native) {
      const code = error instanceof RustHistoryError ? error.code : "source_invalid";
      const status = code === "disabled" ? 403 : code === "cancelled" ? 499 : code === "source_unavailable" ? 404 :
        code === "invalid_request" || code === "pinned_snapshot_required" ? 400 :
          code === "snapshot_changed" || code === "source_changed" || code === "source_unsupported" ? 409 :
            code === "source_too_large" ? 413 : 503;
      return nativeError(code, status);
    }
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
