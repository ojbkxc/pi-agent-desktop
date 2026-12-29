import {
  readAutopilotSettings,
  isAutopilotOriginatedSession,
  type AutopilotSettings,
} from "./autopilot";
import { admitApproval } from "./agent-teams-plan-approval";
import { buildUserApprovalPrompt, checkPlanIdentity, desktopApprovalRequestId, isApproveDisabled } from "./agent-teams-plan";
import { readTeamPlanView } from "./agent-teams-plan-store";
import { findTeamBySession, resolveTeamLeadSession, readTeamConfigSnapshot, UNKNOWN_LEAD_SESSION } from "./agent-teams-swimlane-store";
import { teamExecutionDecision } from "./team-engine/teamExecutionGate";
import { defaultDeliver, type DeliveryResult } from "./agent-teams-unattended-runtime";

/**
 * Unattended team approval.
 *
 * A desktop session may only auto-approve a plan when it was itself started by
 * unattended work (a scheduled run or an autofix task) and the autopilot switch
 * is on. Manual sessions keep the mandatory human review.
 *
 * The marker list itself lives in `lib/autopilot.ts` so `lib/rpc-manager.ts`
 * can share it without pulling this module (and the delivery seam) in.
 */
export { AUTOPILOT_SESSION_MARKERS, isAutopilotOriginatedSession } from "./autopilot";


/** Pure gate: both the master switch and the per-feature flag must be on. */
export function shouldAutoApprove(settings: AutopilotSettings, customTypes: readonly string[]): boolean {
  return settings.enabled && settings.autoApproveTeamPlans && isAutopilotOriginatedSession(customTypes);
}

export interface AutoApproveResult {
  approved: boolean;
  reason?: string;
}

/**
 * Deliver the approval prompt to a team's lead when the settled session is an
 * autopilot session and its team has a plan awaiting review.
 *
 * The actual approve + launch is still done by the lead through `team_plan`
 * (the desktop never writes `plan.json`); this only removes the human click.
 */
export async function autoApproveTeamPlanForSession(input: {
  sessionId: string;
  customTypes: readonly string[];
  settingsPath?: string;
  /**
   * Test seam: how the approval prompt reaches the lead session. Omitted, the
   * real `defaultDeliver` (send to the live lead, or revive it) is used, so
   * production behaviour is unchanged.
   */
  deliver?: (sessionId: string, message: string) => Promise<DeliveryResult>;
}): Promise<AutoApproveResult> {
  const settings = readAutopilotSettings(input.settingsPath);
  if (!shouldAutoApprove(settings, input.customTypes)) return { approved: false, reason: "disabled" };

  const team = await findTeamBySession(input.sessionId);
  if (!team) return { approved: false, reason: "no-team" };
  const plan = await readTeamPlanView(team);
  if (!plan) return { approved: false, reason: "no-plan" };
  if (plan.state !== "review_pending") return { approved: false, reason: `state ${plan.state}` };

  const identity = {
    planId: plan.planId, sessionId: plan.sessionId, incarnationId: plan.incarnationId, expectedRevision: plan.revision,
  };
  const resolvedLead = await resolveTeamLeadSession(team).catch(() => null);
  const recordedLead = plan.sessionId === UNKNOWN_LEAD_SESSION ? null : plan.sessionId;
  if (recordedLead && resolvedLead && recordedLead !== resolvedLead) return { approved: false, reason: "lead-mismatch" };
  const deliverTo = recordedLead ?? resolvedLead;
  // A child's scheduled marker cannot authorize a different session's plan.
  if (!deliverTo || deliverTo !== input.sessionId) return { approved: false, reason: "lead-mismatch" };

  const config=await readTeamConfigSnapshot(team,true).catch(()=>null);
  if(!config?.rawName)return {approved:false,reason:"team-scope-unavailable"};
  const allowed=await teamExecutionDecision(config.rawName,"auto-prompt",{sessionId:deliverTo});
  if(!allowed.allowed)return {approved:false,reason:"team-runtime-blocked"};
  const requestId = desktopApprovalRequestId(plan);
  const current = await readTeamPlanView(team);
  if (!current || !checkPlanIdentity(current, identity).ok || current.state !== "review_pending" || isApproveDisabled(current)) {
    return { approved: false, reason: "plan-changed-or-invalid" };
  }
  let admission: Awaited<ReturnType<typeof admitApproval>>;
  try {
    admission = await admitApproval(team, identity, deliverTo, requestId);
  } catch {
    return { approved: false, reason: "approval-admission-write-failed" };
  }
  if (!admission.admitted) return { approved: false, reason: "already-delivered" };

  const latest = await readTeamPlanView(team);
  if (!latest || !checkPlanIdentity(latest, identity).ok || latest.state !== "review_pending" || isApproveDisabled(latest)
    || !shouldAutoApprove(readAutopilotSettings(input.settingsPath), input.customTypes)) {
    await admission.finish("not-delivered").catch(() => undefined);
    return { approved: false, reason: "plan-changed-or-disabled" };
  }
  if(!(await teamExecutionDecision(config.rawName,"auto-prompt",{sessionId:deliverTo})).allowed){
    await admission.finish("not-delivered").catch(()=>undefined);
    return {approved:false,reason:"team-runtime-blocked"};
  }
  const deliver = input.deliver ?? ((sessionId:string,message:string)=>defaultDeliver(sessionId,message,config.rawName));
  let result: DeliveryResult;
  try {
    result = await deliver(deliverTo, buildUserApprovalPrompt(latest, "autopilot"));
  } catch {
    result = { ok: false, reason: "delivery failed" };
  }
  try {
    await admission.finish(result.ok ? "delivered" : "unknown");
  } catch {
    return { approved: false, reason: "approval-receipt-unknown" };
  }
  if (!result.ok) return { approved: false, reason: result.reason ?? "delivery failed" };
  console.warn(`[pi-web] autopilot: auto-approved plan ${plan.planId} r${plan.revision} for team ${team}`);
  return { approved: true };
}
