import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";
import { getComposerQueueVersion, getPendingComposerMessages } from "@/lib/composer-queue";
import { independentSessionStorageEnabled, isIndependentSessionStoragePath } from "@/lib/independent-session-storage";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const unavailable = () => NextResponse.json({ error: "Session not found" }, { status: 404 });
  try {
    const rpc = getRpcSession(id);
    if (rpc?.isAlive()) {
      // A live, not-yet-persisted composer is valid, but a retained wrapper
      // whose storage was redirected is not. Keep this UI endpoint aligned
      // with the same independent admission used by /api/agent/[id].
      if (!isIndependentSessionStoragePath(rpc.sessionFile, { allowMissing: true })) return unavailable();
      const state = await rpc.send({ type: "get_state" });
      // get_state may await the extension binding; recheck before returning
      // private data from a wrapper which lost storage admission meanwhile.
      if (!isIndependentSessionStoragePath(rpc.sessionFile, { allowMissing: true })) return unavailable();
      return NextResponse.json({ running: true, state });
    }

    const path = await resolveSessionPath(id);
    // The resolver allows cached paths for unflushed/deleted sessions. Only
    // the live branch above may use that exception; cold history needs an
    // ordinary existing owned transcript (compatible policy is unchanged).
    if (!path || !isIndependentSessionStoragePath(path)) return unavailable();
    const pending = getPendingComposerMessages(id);
    return NextResponse.json({ running: false, ...(pending.length ? { state: { queuedMessages: { pending, pendingVersion: getComposerQueueVersion(id) } } } : {}) });
  } catch (error) {
    if (independentSessionStorageEnabled() && (error as { code?: unknown; status?: unknown })?.code === "independent_storage_unverified") return unavailable();
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
