"use client";

import {createContext} from "react";
import type {TeamWorkbenchSnapshot} from "@/lib/agent-teams-swimlane";

export interface TeamOpeningIdentity {
  teamId:string;
  incarnationId:string;
  leadSessionId:string;
  createdAt:string;
}
export interface TeamConversationNavigation {
  sessionId:string|null;
  snapshot:TeamWorkbenchSnapshot|null;
  error:string|null;
  /** The mounted conversation has retained its exact snapshot but is awaiting a fresh read. */
  verifying?: boolean;
  openTeam:(identity:TeamOpeningIdentity,trigger:HTMLButtonElement)=>void;
  requestRefresh:(sessionId:string,creationKey:string)=>void;
}
/** Canonical current conversation team state. Message cards never look up
 * their own latest team or use window.location to replace the conversation. */
export const TeamConversationContext=createContext<TeamConversationNavigation|null>(null);

export function teamOpeningIdentity(snapshot:TeamWorkbenchSnapshot):TeamOpeningIdentity|null {
  const team=snapshot.team;
  if(!team.id||!team.incarnationId||!team.leadSessionId||team.leadSessionId==="unknown-session"||
    !Number.isFinite(Date.parse(team.createdAt)))return null;
  return {teamId:team.id,incarnationId:team.incarnationId,leadSessionId:team.leadSessionId,createdAt:team.createdAt};
}
/** The header can be shown from a real member conversation as well as the
 * lead. A foreign or ambiguous snapshot cannot become an opening action. */
export function teamOpeningIdentityForSession(snapshot:TeamWorkbenchSnapshot|null,sessionId:string|null):TeamOpeningIdentity|null {
  if(!snapshot||!sessionId||sessionId==="unknown-session")return null;
  const identity=teamOpeningIdentity(snapshot);
  if(!identity)return null;
  if(identity.leadSessionId===sessionId)return identity;
  const matches=snapshot.members.filter(member=>member.sessionId===sessionId);
  return matches.length===1&&!matches[0].isLead?identity:null;
}
export function matchesTeamOpeningIdentity(snapshot:TeamWorkbenchSnapshot,expected:TeamOpeningIdentity):boolean {
  const actual=teamOpeningIdentity(snapshot);
  return !!actual&&actual.teamId===expected.teamId&&actual.incarnationId===expected.incarnationId&&
    actual.leadSessionId===expected.leadSessionId&&actual.createdAt===expected.createdAt;
}
/** A historical successful tool result is not evidence of the current
 * incarnation. The current exact lead/creation name and recorded time window
 * must agree; absent or contradictory timestamps fail closed. */
export function teamForRecordedCreation(
  navigation:TeamConversationNavigation|null,
  record:{sessionId?:string;requestedTeamName?:string;callTimestamp?:number;resultTimestamp?:number;hasResult?:boolean;isError?:boolean},
):TeamWorkbenchSnapshot|null {
  const snapshot=navigation?.snapshot;
  if(!navigation||!snapshot||navigation.error||!record.hasResult||record.isError||!record.sessionId||
    navigation.sessionId!==record.sessionId||snapshot.team.leadSessionId!==record.sessionId||
    !record.requestedTeamName||snapshot.team.name!==record.requestedTeamName||!teamOpeningIdentity(snapshot))return null;
  const start=record.callTimestamp,end=record.resultTimestamp,created=Date.parse(snapshot.team.createdAt);
  if(typeof start!=="number"||typeof end!=="number"||!Number.isFinite(start)||!Number.isFinite(end)||created<start||created>end)return null;
  return snapshot;
}
