import { assignmentCustody, type AssignmentCustody } from "./assignmentCustody";
import { captureMailboxDirectoryScope, captureOrdinaryMailboxScope, verifyOrdinaryMailboxScope, readScopedPersistedMember, type OrdinaryMailboxScope } from "./ordinaryMailboxScope";
import { isLifecyclePersisted } from "./constants";
import { peekLifecycle, type MemberLifecycleEntry } from "./teamLifecycle";

export interface ObservedAssignmentCustody {
  custody?: AssignmentCustody;
  status?: MemberLifecycleEntry["status"];
  assertCurrent(): Promise<void>;
}

/** A stale cache cannot overrule the current persisted registration. */
export async function persistedCustodyCurrent(scope:OrdinaryMailboxScope,entry:MemberLifecycleEntry|undefined):Promise<boolean>{
  if(!entry)return false;
  if(!isLifecyclePersisted())return true;
  const durable=await readScopedPersistedMember(scope);
  return !!durable && durable.sessionId===entry.sessionId && durable.sessionFile===entry.sessionFile
    && durable.generation===entry.generation && durable.executionId===entry.executionId
    && durable.status===entry.status && durable.completionEvidenceInvalid===entry.completionEvidenceInvalid;
}

/** Observe the exact live registry registration, without reviving it or
 * inferring ownership from old session logs. No live registration means
 * unbound; an explicit lead may still record pending work for later review. */
export async function observeAssignmentCustody(teamName: string, member: string): Promise<ObservedAssignmentCustody> {
  const scope = await captureOrdinaryMailboxScope(await captureMailboxDirectoryScope(teamName), member);
  const lifecycle = peekLifecycle(teamName);
  const entry = await lifecycle?.get(member);
  if (await lifecycle?.hasReadFailure()) throw Error("成员运行归属不可读。");
  const custody = await persistedCustodyCurrent(scope,entry) ? assignmentCustody(scope, entry) : undefined;
  const assertCurrent = async () => {
    await verifyOrdinaryMailboxScope(scope, false);
    const current = await lifecycle?.get(member);
    if (peekLifecycle(teamName) !== lifecycle || await lifecycle?.hasReadFailure() ||
        current?.sessionId !== entry?.sessionId || current?.generation !== entry?.generation ||
        current?.executionId !== entry?.executionId || current?.sessionFile !== entry?.sessionFile ||
        (custody && !await persistedCustodyCurrent(scope,current))) {
      throw Error("派活目标身份已变化，请核对后重新分配。");
    }
  };
  await assertCurrent();
  return { custody, status:entry?.status, assertCurrent };
}
