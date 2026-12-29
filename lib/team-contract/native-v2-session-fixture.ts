/** Independently pinned fixed synthetic plan shared by the native CLI bridge
 * and browser-only session rehearsal verifier. No Node imports/receipt bytes. */
import type { SyntheticPlanV2 } from "./baseline-v2";

export const FIXTURE = "fixture-ingress-dag";
export const TEAM = "fixture-ingress-dag:v2-team";
export const INC = "fixture-ingress-dag:v2-inc:review-01";
export const PLAN = "8752a1581a149760b527ba45a3e062400e5342429ff277d8269635d3a14e6c79";
export const REVIEW = "d1aaf9d41c935e9b2866966ffe17113e73a83ea5b01e85c9e7ea0b40025cf202";
export const SESSION_FINAL_REVISION=3;
export const SESSION_FINAL_HEAD="e1d30ba5794ede47ff705c491f395c8239f917ffd8675f075f2acd21ca15a31e";
export function expectedPlan(): SyntheticPlanV2 {
  const member = (id: string) => `${FIXTURE}:member:${id}`;
  const task = (id: string) => `${FIXTURE}:task:${id}`;
  return { schemaVersion: 2, kind: "synthetic-team-plan-v2", fixtureId: FIXTURE, teamId: TEAM, incarnationId: INC,
    maxConcurrentTasks: 2,
    members: [{ memberId: member("m-1"), role: "lead" }, { memberId: member("m-2"), role: "worker" },
      { memberId: member("m-3"), role: "worker" }, { memberId: member("m-4"), role: "reviewer" }],
    tasks: [
      { taskId: task("t-1"), ownerId: member("m-3"), dependencyIds: [] },
      { taskId: task("t-2"), ownerId: member("m-2"), dependencyIds: [] },
      { taskId: task("t-3"), ownerId: member("m-3"), dependencyIds: [task("t-2")] },
      { taskId: task("t-4"), ownerId: member("m-2"), dependencyIds: [task("t-1"), task("t-3")] },
    ] };
}
