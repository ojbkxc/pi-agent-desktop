/** Internal-only automated prompt custody. Never serialize these callbacks into
 * a command payload or accept them from an HTTP request. */
export class ScheduledExecutionBlocked extends Error {
  constructor(){super("目标会话或自动任务状态已变化，未投递");this.name="ScheduledExecutionBlocked";}
}
/** SDK was already entered: abort may be requested, but transport outcome
 * cannot be treated as definitely not sent. Never retry this same attempt. */
export class ScheduledPromptOutcomeUncertain extends Error {
  constructor(){super("自动投递已进入 SDK，实际发送结果未确认，请核对后处理");this.name="ScheduledPromptOutcomeUncertain";}
}
export interface ScheduledPromptGuard {
  /** Revalidate external ownership after an asynchronous preflight. */
  verify():Promise<void>;
  /** Synchronous check at the final local SDK boundary, and SDK start ack. */
  assertCurrent():void;
  /** Optional commit at the SDK started acknowledgement (not a completion). */
  commitStart?():void;
}
