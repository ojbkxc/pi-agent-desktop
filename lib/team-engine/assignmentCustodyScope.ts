import { assignmentCustody, type AssignmentCustody } from "./assignmentCustody";
import { captureMailboxDirectoryScope, captureOrdinaryMailboxScope, verifyOrdinaryMailboxScope } from "./ordinaryMailboxScope";
import { peekLifecycle } from "./teamLifecycle";

export interface ObservedAssignmentCustody {
  custody?: AssignmentCustody;
  assertCurrent(): Promise<void>;
}

/** Observe the exact live registry registration, without reviving it or
 * inferring ownership from old session logs. No live registration means
 * unbound; an explicit lead may still record pending work for later review. */
export async function observeAssignmentCustody(teamName: string, member: string): Promise<ObservedAssignmentCustody> {
  const scope = await captureOrdinaryMailboxScope(await captureMailboxDirectoryScope(teamName), member);
  const lifecycle = peekLifecycle(teamName);
  const entry = await lifecycle?.get(member);
  if (await lifecycle?.hasReadFailure()) throw Error("成员运行归属不可读。");
  const custody = assignmentCustody(scope, entry);
  const assertCurrent = async () => {
    await verifyOrdinaryMailboxScope(scope, false);
    const current = await lifecycle?.get(member);
    if (peekLifecycle(teamName) !== lifecycle || await lifecycle?.hasReadFailure() ||
        current?.sessionId !== entry?.sessionId || current?.generation !== entry?.generation ||
        current?.executionId !== entry?.executionId || current?.sessionFile !== entry?.sessionFile) {
      throw Error("派活目标身份已变化，请核对后重新分配。");
    }
  };
  await assertCurrent();
  return { custody, assertCurrent };
}
