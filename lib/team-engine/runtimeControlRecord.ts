import type { RuntimeControlRecord } from "../agent-teams-runtime-control";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isRuntimeRecord(raw: unknown): raw is RuntimeControlRecord {
  if (!isObject(raw) || raw.schemaVersion !== 1 || !nonempty(raw.teamName)
    || !nonempty(raw.incarnationId) || !nonempty(raw.leadSessionId)
    || raw.ownerId !== `session:${raw.leadSessionId}`
    || !isCounter(raw.revision) || raw.revision < 1 || !isCounter(raw.epoch) || !isCounter(raw.updatedAt)
    || (raw.status !== "running" && raw.status !== "paused" && raw.status !== "partial")
    || (raw.pausedAt !== undefined && !isCounter(raw.pausedAt))
    || (raw.error !== undefined && typeof raw.error !== "string")
    || (raw.memberErrors !== undefined && (!isObject(raw.memberErrors)
      || !Object.values(raw.memberErrors).every((value) => typeof value === "string")))) return false;
  const resume = raw.resume;
  return resume === undefined || (isObject(resume) && nonempty(resume.requestId)
    && isCounter(resume.epoch) && resume.epoch <= raw.epoch && isCounter(resume.createdAt)
    && Array.isArray(resume.eligibleSessionIds) && resume.eligibleSessionIds.every(nonempty)
    && Array.isArray(resume.startedSessionIds) && resume.startedSessionIds.every(nonempty));
}
