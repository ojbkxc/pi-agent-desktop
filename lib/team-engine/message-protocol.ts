/**
 * Message protocol for inter-agent communication.
 */

import { randomUUID } from "node:crypto";

export const MessageType = {
  TEXT: "text",
  IDLE_NOTIFICATION: "idle_notification",
  TASK_ASSIGNMENT: "task_assignment",
  PERMISSION_REQUEST: "permission_request",
  PERMISSION_RESPONSE: "permission_response",
  PLAN_APPROVAL_REQUEST: "plan_approval_request",
  PLAN_APPROVAL_RESPONSE: "plan_approval_response",
  SHUTDOWN_REQUEST: "shutdown_request",
  SHUTDOWN_APPROVED: "shutdown_approved",
  SHUTDOWN_REJECTED: "shutdown_rejected",
  TEAM_PERMISSION_UPDATE: "team_permission_update",
  MODE_SET_REQUEST: "mode_set_request",
  SANDBOX_PERMISSION_REQUEST: "sandbox_permission_request",
  SANDBOX_PERMISSION_RESPONSE: "sandbox_permission_response",
} as const;

export type MessageTypeValue = (typeof MessageType)[keyof typeof MessageType];

export interface IdleNotificationMessage {
  type: typeof MessageType.IDLE_NOTIFICATION;
  from: string;
  timestamp: string;
  idleReason?: "available" | "interrupted" | "failed";
  summary?: string;
  completedTaskId?: string;
  completedStatus?: "resolved" | "blocked" | "failed";
  failureReason?: string;
  result?: string;
}

export interface TaskAssignmentMessage {
  type: typeof MessageType.TASK_ASSIGNMENT;
  taskId: string;
  subject: string;
  description: string;
  assignedBy: string;
  timestamp: string;
}

export interface PermissionRequestMessage {
  type: typeof MessageType.PERMISSION_REQUEST;
  request_id: string;
  agent_id: string;
  tool_name: string;
  tool_use_id: string;
  description: string;
  input: Record<string, unknown>;
  permission_suggestions: unknown[];
}

export interface PermissionResponseMessage {
  type: typeof MessageType.PERMISSION_RESPONSE;
  request_id: string;
  subtype: "success" | "error";
  error?: string;
  updated_input?: Record<string, unknown>;
}

export interface PlanApprovalRequestMessage {
  type: typeof MessageType.PLAN_APPROVAL_REQUEST;
  from: string;
  timestamp: string;
  planFilePath: string;
  planContent: string;
  requestId: string;
}

export interface PlanApprovalResponseMessage {
  type: typeof MessageType.PLAN_APPROVAL_RESPONSE;
  requestId: string;
  approved: boolean;
  feedback?: string;
  timestamp: string;
  permissionMode?: string;
}

export interface ShutdownRequestMessage {
  type: typeof MessageType.SHUTDOWN_REQUEST;
  requestId: string;
  from: string;
  reason?: string;
  timestamp: string;
}

export interface ShutdownApprovedMessage {
  type: typeof MessageType.SHUTDOWN_APPROVED;
  requestId: string;
  from: string;
  timestamp: string;
}

export interface ShutdownRejectedMessage {
  type: typeof MessageType.SHUTDOWN_REJECTED;
  requestId: string;
  from: string;
  reason: string;
  timestamp: string;
}

export interface ModeSetRequestMessage {
  type: typeof MessageType.MODE_SET_REQUEST;
  mode: string;
  from: string;
}

export interface SandboxPermissionRequestMessage {
  type: typeof MessageType.SANDBOX_PERMISSION_REQUEST;
  requestId: string;
  workerId: string;
  workerName: string;
  hostPattern: { host: string };
  createdAt: number;
}

export interface SandboxPermissionResponseMessage {
  type: typeof MessageType.SANDBOX_PERMISSION_RESPONSE;
  requestId: string;
  host: string;
  allow: boolean;
  timestamp: string;
}

export type StructuredMessage =
  | IdleNotificationMessage
  | TaskAssignmentMessage
  | PermissionRequestMessage
  | PermissionResponseMessage
  | PlanApprovalRequestMessage
  | PlanApprovalResponseMessage
  | ShutdownRequestMessage
  | ShutdownApprovedMessage
  | ShutdownRejectedMessage
  | ModeSetRequestMessage
  | SandboxPermissionRequestMessage
  | SandboxPermissionResponseMessage;

export function serializeMessage(message: StructuredMessage): string {
  return JSON.stringify(message);
}

export function deserializeMessage(text: string): StructuredMessage | null {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "type" in parsed) {
      return parsed as StructuredMessage;
    }
  } catch {
    // Not valid JSON
  }
  return null;
}

export function isStructuredProtocolMessage(text: string): boolean {
  return deserializeMessage(text) !== null;
}

export function createIdleNotification(
  from: string,
  options?: {
    idleReason?: IdleNotificationMessage["idleReason"];
    summary?: string;
    completedTaskId?: string;
    completedStatus?: "resolved" | "blocked" | "failed";
    failureReason?: string;
    result?: string;
  },
): IdleNotificationMessage {
  return {
    type: MessageType.IDLE_NOTIFICATION,
    from,
    timestamp: new Date().toISOString(),
    idleReason: options?.idleReason,
    summary: options?.summary,
    completedTaskId: options?.completedTaskId,
    completedStatus: options?.completedStatus,
    failureReason: options?.failureReason,
    result: options?.result,
  };
}

export function createTaskAssignment(params: {
  taskId: string;
  subject: string;
  description: string;
  assignedBy: string;
}): TaskAssignmentMessage {
  return {
    type: MessageType.TASK_ASSIGNMENT,
    taskId: params.taskId,
    subject: params.subject,
    description: params.description,
    assignedBy: params.assignedBy,
    timestamp: new Date().toISOString(),
  };
}

export function createShutdownRequest(params: { from: string; reason?: string }): ShutdownRequestMessage {
  return {
    type: MessageType.SHUTDOWN_REQUEST,
    requestId: `shutdown-${randomUUID()}`,
    from: params.from,
    reason: params.reason,
    timestamp: new Date().toISOString(),
  };
}
