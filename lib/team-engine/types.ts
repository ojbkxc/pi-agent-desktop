/**
 * Type definitions for internal team-engine.
 */

import type { TeamFile } from "./teamHelpers";
import type { TeamPlanMember, TeamPlanRecord, TeamPlanTask } from "./teamPlan";

export type MemberStatus =
  | "idle"
  | "running"
  | "waiting_for_dependencies"
  | "terminated"
  | "error";

export type TaskStatus =
  | "pending"
  | "assigned"
  | "in_progress"
  | "completed"
  | "blocked"
  | "failed";

export interface TeamMember {
  id: string;
  name: string;
  agentType: string;
  prompt: string;
  model?: string;
  providerId?: string | null;
  isolation?: "worktree";
  status: MemberStatus;
  sessionId?: string;
  color?: string;
  joinedAt: number;
  lastError?: string;
}

export interface TeamTask {
  id: string;
  subject: string;
  description?: string;
  ownerId?: string;
  dependencies: string[];
  status: TaskStatus;
}

export interface Team {
  name: string;
  description?: string;
  createdAt: number;
  leadAgentId: string;
  leadSessionId?: string;
  members: TeamMember[];
  tasks: TeamTask[];
}

export interface TeamMessage {
  id: string;
  from: string;
  to: string | "*";
  text: string;
  timestamp: string;
  read: boolean;
  color?: string;
  summary?: string;
}

export interface TeamPlan {
  planId: string;
  teamName: string;
  state: TeamPlanRecord["state"];
  revision: number;
  members: TeamPlanMember[];
  tasks: TeamPlanTask[];
  createdAt: number;
  updatedAt: number;
}

export interface TeamRuntime {
  name: string;
  teamFile: TeamFile;
  plan: TeamPlanRecord | null;
  members: Map<string, TeamMember>;
  tasks: Map<string, TeamTask>;
  messages: TeamMessage[];
  lastReconciledAt: number;
}

export interface FleetMemberRow {
  name: string;
  agentType: string;
  status: MemberStatus;
  model?: string;
  color?: string;
  lastError?: string;
  taskSubject?: string;
}

export interface FleetTaskRow {
  id: string;
  subject: string;
  ownerId?: string;
  status: TaskStatus;
  dependencies: string[];
}

export interface TeamFleetSnapshot {
  teams: Array<{
    name: string;
    description?: string;
    memberCount: number;
    taskCount: number;
    planState?: TeamPlanRecord["state"];
    members: FleetMemberRow[];
    tasks: FleetTaskRow[];
  }>;
  totalTeams: number;
  totalMembers: number;
  totalTasks: number;
}
