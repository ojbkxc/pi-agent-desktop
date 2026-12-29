/**
 * Desktop-owned approval delivery admission. Never mutate the upstream plan.
 * A per-review exclusive file is created and synced before invoking the lead.
 * If the process stops or delivery throws, the intent is retained: retrying
 * that exact review cannot create a second model turn. No automatic replay.
 */
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { getTeamDir } from "./team-engine/teamHelpers";
import type { PlanIdentity } from "./agent-teams-plan";

type ApprovalState = "pending" | "delivered" | "unknown" | "not-delivered";
interface ApprovalRecord {
  version: 1;
  identity: PlanIdentity;
  lead: string;
  requestId: string;
  state: ApprovalState;
}

function key(identity: PlanIdentity): string {
  return JSON.stringify([identity.planId, identity.sessionId, identity.incarnationId, identity.expectedRevision]);
}

function pathFor(team: string, identity: PlanIdentity): string {
  return join(getTeamDir(team), `desktop-approval-${createHash("sha256").update(key(identity)).digest("hex")}.json`);
}

export async function admitApproval(team: string, identity: PlanIdentity, lead: string, requestId: string): Promise<
  | { admitted: true; finish: (state: Exclude<ApprovalState, "pending">) => Promise<void> }
  | { admitted: false; state: ApprovalState | "unreadable" }
> {
  const path = pathFor(team, identity);
  const intent: ApprovalRecord = { version: 1, identity, lead, requestId, state: "pending" };
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // A concurrent writer may still be filling this file. An incomplete or
    // invalid record is not permission to send, even after a process restart.
    try {
      const saved = JSON.parse(await readFile(path, "utf8")) as ApprovalRecord;
      if (saved.version === 1 && key(saved.identity) === key(identity)
        && saved.requestId === requestId && saved.lead === lead
        && ["pending", "delivered", "unknown", "not-delivered"].includes(saved.state)) {
        return { admitted: false, state: saved.state };
      }
    } catch { /* fail closed */ }
    return { admitted: false, state: "unreadable" };
  }
  try {
    await handle.writeFile(JSON.stringify(intent) + "\n", "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  return {
    admitted: true,
    async finish(state) {
      // Preserve the existing admission if writing or replacing the receipt
      // fails. No path turns a partial write into a fresh admission.
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        const receipt = await open(temp, "wx", 0o600);
        try {
          await receipt.writeFile(JSON.stringify({ ...intent, state }) + "\n", "utf8");
          await receipt.sync();
        } finally {
          await receipt.close();
        }
        await rename(temp, path);
      } finally {
        await unlink(temp).catch(() => undefined);
      }
    },
  };
}

/** The model's approval tool must present proof of the exact previously admitted
 * review, not merely invent a deterministic-looking request id. The engine
 * still commits under its own plan lock and expectedRevision CAS. */
export async function hasApprovalAdmission(team: string, identity: PlanIdentity, lead: string, requestId: string): Promise<boolean> {
  try {
    const saved = JSON.parse(await readFile(pathFor(team, identity), "utf8")) as ApprovalRecord;
    return saved.version === 1 && key(saved.identity) === key(identity)
      && saved.lead === lead && saved.requestId === requestId
      && ["pending", "delivered", "unknown"].includes(saved.state);
  } catch {
    return false;
  }
}
