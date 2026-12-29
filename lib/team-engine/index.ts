/**
 * lib/team-engine —— 收编后的内置 Agent Teams 核心引擎。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  COMPAT_VERSION,
  appendCompatEntry,
  asCompatApi,
  onCompat,
} from "./compat";
import { resolveTeamHost, type TeamHost } from "./teamHost";
import { createTeamRuntime, registerTeamTools, type TeamRuntimeOptions } from "./teamTools";
import { registerTeamCommands } from "./teamCommands";

export const PI_TEAM_EXTENSION_NAME = "pi-team";

export default function piTeamExtension(
  pi: ExtensionAPI,
  host?: TeamHost,
  options?: TeamRuntimeOptions,
): void {
  const compat = asCompatApi(pi);
  const resolvedHost = resolveTeamHost(host);
  const runtime = createTeamRuntime(resolvedHost, undefined, options);

  registerTeamTools(compat, runtime);
  registerTeamCommands(compat, runtime);

  const teamName = runtime.teamName;
  if (teamName) {
    runtime.subscribeHostFinish(teamName);
  }

  onCompat(compat, "session_start", (event) => {
    appendCompatEntry(compat, "pi-team/loaded", {
      compatVersion: COMPAT_VERSION,
      hostKind: resolvedHost.kind,
      team: teamName ?? null,
      reason: event.reason ?? null,
    });
  });

  onCompat(compat, "session_shutdown", () => {
    // The persisted team survives; this session's listeners and in-flight
    // startup receipt buffers do not survive reload/shutdown.
    runtime.dispose();
  });
}

export function createPiTeamExtension(
  pi: ExtensionAPI,
  host?: TeamHost,
  options?: TeamRuntimeOptions,
): void {
  piTeamExtension(pi, host, options);
}

export {
  setInjectedHost,
  resolveTeamHost,
  createNoopHost,
  getInjectedHost,
  type TeamHost,
  type MemberRunHandle,
  type MemberRunStatus,
  type MemberSpawnRequest,
  type MemberReviveRequest,
} from "./teamHost";

export {
  getLifecycle,
  peekLifecycle,
  hasLifecycle,
  dropLifecycle,
  TeamLifecycle,
  type MemberLifecycleEntry,
  type MemberLifecycleStatus,
  type ReleaseResult,
} from "./teamLifecycle";

export {
  getBus,
  peekBus,
  hasBus,
  dropBus,
  TeamBus,
  type DeliveryReceipt,
  type DeliveryOutcome,
  type BusContext,
  type BusSendOptions,
} from "./teamBus";

export {
  readTeamPlan,
  setRunningMemberRuntime,
  TeamPlanError,
} from "./teamPlanStore";

export {
  readMergedMemberNames,
  upsertTeamMemberAsync,
  readTeamFileAsync,
  writeTeamFileAsync,
  sanitizeName,
  getTeamDir,
  getTeamDisplayName,
} from "./teamHelpers";

export {
  claimTicket,
  addDependency,
  removeDependency,
  markTicketListDeleted,
  readTicketsRevision,
  readTicketListLifecycle,
  listTickets,
  readTicket,
  createTicket,
  TeamTicketError,
  type Ticket,
  type ClaimTicketResult,
  type ClaimRejectReason,
} from "./teamTickets";

export { writeToMailbox } from "./teammateMailbox";
export type { SessionInfoSnapshot, TeamRuntimeOptions } from "./teamTools";
